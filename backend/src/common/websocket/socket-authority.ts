import type { Socket } from 'socket.io';
import { IsNull, type Repository } from 'typeorm';
import type { AuthSession } from '../../modules/auth/entities/auth-session.entity';
import { readCurrentAuthority } from '../../modules/auth/current-authority';
import { assertWorkosSessionAllowed } from '../../modules/auth/workos-revocation.util';
import type { SocketAuthContext } from './socket-auth.util';

export const SOCKET_RECHECK_MS = 10000;
export const SOCKET_AUTH_TIMEOUT_MS = 2000;
type Entry = { client: Socket; auth: SocketAuthContext; timer?: NodeJS.Timeout; expiry?: NodeJS.Timeout; checking?: Promise<SocketAuthContext | null> };

/** Each replica checks the shared database: no process-local revocation bus is trusted. */
export class SocketAuthority {
  private entries = new Map<string, Entry>();
  private initializing = new WeakMap<Socket, Promise<boolean>>();
  private closed = false;
  constructor(private readonly sessions: Repository<AuthSession>) {}

  authenticateAndAttach(client: Socket, authenticate: () => Promise<SocketAuthContext>): Promise<boolean> {
    const existing = this.initializing.get(client);
    if (existing) return existing;
    if (this.closed) return Promise.resolve(false);

    let timeout: NodeJS.Timeout;
    const attempt = Promise.race([
      Promise.resolve().then(authenticate),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Socket authentication unavailable')), SOCKET_AUTH_TIMEOUT_MS);
        timeout.unref();
      }),
    ]).then(auth => !this.closed && client.connected && this.attach(client, auth))
      .finally(() => {
        clearTimeout(timeout);
        this.initializing.delete(client);
      });
    this.initializing.set(client, attempt);
    return attempt;
  }

  async attach(client: Socket, auth: SocketAuthContext): Promise<boolean> {
    this.remove(client);
    if (!Number.isFinite(auth.expiresAt) || auth.expiresAt <= Date.now()) {
      client.disconnect(true);
      return false;
    }
    const entry: Entry = { client, auth };
    this.entries.set(client.id, entry);
    client.once('disconnect', () => this.remove(client));
    // Clamp long-lived JWT timers; re-arm rather than allowing Node's overflow-to-1ms.
    const expire = () => {
      if (this.entries.get(client.id) !== entry) return;
      const remaining = auth.expiresAt - Date.now();
      if (remaining <= 0) return this.deny(entry);
      entry.expiry = setTimeout(expire, Math.min(remaining, 2147483647));
      entry.expiry.unref();
    };
    expire();
    const poll = async () => {
      if (!await this.checkAuthority(client)) return;
      if (this.entries.get(client.id) !== entry) return;
      entry.timer = setTimeout(poll, SOCKET_RECHECK_MS);
      entry.timer.unref();
    };
    await poll();
    return this.entries.get(client.id) === entry;
  }

  remove(client: Socket) {
    const entry = this.entries.get(client.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    clearTimeout(entry.expiry);
    this.entries.delete(client.id);
    delete client.data.auth;
  }

  close() {
    this.closed = true;
    for (const entry of this.entries.values()) this.deny(entry);
  }

  private deny(entry: Entry) {
    if (this.entries.get(entry.client.id) !== entry) return;
    this.remove(entry.client);
    entry.client.disconnect(true);
  }

  async authorize(client: Socket): Promise<SocketAuthContext | null> {
    // Socket.IO emits its connection event before the async gateway startup
    // is finished. In particular, clients may subscribe immediately.
    const pending = this.initializing.get(client);
    if (pending && !await pending.catch(() => false)) return null;
    return this.checkAuthority(client);
  }

  private async checkAuthority(client: Socket): Promise<SocketAuthContext | null> {
    const entry = this.entries.get(client.id);
    if (!entry) return null;
    if (!client.connected || entry.auth.expiresAt <= Date.now()) {
      this.deny(entry);
      return null;
    }
    if (entry.checking) return entry.checking;
    const check = async () => {
      let timeout: NodeJS.Timeout;
      try {
        const { userId, organizationId, sessionId } = entry.auth;
        if (!sessionId) throw new Error('Missing session');
        const result = await Promise.race([
          Promise.all([
            this.sessions.findOne({ where: { id: sessionId, userId, organizationId, revokedAt: IsNull() } }),
            readCurrentAuthority(this.sessions.manager, userId, organizationId),
          ]).then(async result => {
            if (result[0]) await assertWorkosSessionAllowed(this.sessions.manager, result[0], result[1].user);
            return result;
          }),
          new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Authorization unavailable')), SOCKET_AUTH_TIMEOUT_MS); }),
        ]);
        if (!result[0] || !result[1] || !client.connected || entry.auth.expiresAt <= Date.now() || this.entries.get(client.id) !== entry) {
          throw new Error('Authority expired');
        }
        entry.auth = { ...entry.auth, email: result[1].user.email, roles: result[1].roles };
        client.data.auth = entry.auth;
        return entry.auth;
      } catch {
        this.deny(entry);
        return null;
      } finally {
        clearTimeout(timeout);
      }
    };
    entry.checking = check();
    try { return await entry.checking; } finally { entry.checking = undefined; }
  }

  async emit(room: string, event: string, payload: unknown, requiredRoles?: readonly string[]) {
    // Local sockets only: every replica must apply this check before its own delivery.
    await Promise.all([...this.entries.values()].filter(({ client }) => client.rooms.has(room)).map(async ({ client }) => {
      const auth = await this.authorize(client);
      if (auth && (!requiredRoles || requiredRoles.some((role) =>
        auth.roles.some((currentRole) => currentRole.trim().toUpperCase() === role),
      ))) {
        client.emit(event, payload);
      }
    }));
  }
}
