import { afterEach, describe, expect, it, vi } from 'vitest';
import { SocketAuthority, SOCKET_RECHECK_MS, SOCKET_AUTH_TIMEOUT_MS } from './socket-authority';

describe('bounded socket authority', () => {
  afterEach(() => vi.useRealTimers());
  function fixture() {
    const membership = { role: 'DISPATCHER', roles: ['DISPATCHER'] };
    const repo: any = { findOne: vi.fn(async () => ({ id: 'session' })), manager: { getRepository: (entity: any) => ({ findOne: vi.fn(async () => entity.name === 'AppUser' ? { id: 'user', isActive: true } : entity.name === 'OrganizationMembership' ? membership : null) }) } };
    const client: any = { id: 'client', connected: true, data: {}, rooms: new Set(['room']), once: vi.fn(), emit: vi.fn(), disconnect: vi.fn(() => { client.connected = false; }) };
    const auth = { token: 'synthetic', userId: 'user', sessionId: 'session', organizationId: 'org', roles: ['DISPATCHER'], expiresAt: Date.now() + 60000 };
    return { repo, client, auth, authority: new SocketAuthority(repo) };
  }
  it('waits for initial authority when the client subscribes on its connect event', async () => {
    const f = fixture();
    let release!: (value: typeof f.auth) => void;
    const tokenCheck = new Promise<typeof f.auth>(resolve => { release = resolve; });
    const initialization = f.authority.authenticateAndAttach(f.client, () => tokenCheck);
    let settled = false;
    const subscription = f.authority.authorize(f.client).then(result => {
      settled = true;
      return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(f.client.data.auth).toBeUndefined();
    release(f.auth);
    expect(await initialization).toBe(true);
    expect(await subscription).toMatchObject({ organizationId: 'org', roles: ['DISPATCHER'] });
    f.authority.close();
  });
  it('does not authorize a subscription while an invalid initial check is pending', async () => {
    const f = fixture();
    let rejectToken!: (error: Error) => void;
    const tokenCheck = new Promise<typeof f.auth>((_resolve, reject) => { rejectToken = reject; });
    const initialization = f.authority.authenticateAndAttach(f.client, () => tokenCheck);
    const rejected = expect(initialization).rejects.toThrow('invalid fixture');
    const subscription = f.authority.authorize(f.client);
    rejectToken(new Error('invalid fixture'));
    await rejected;
    expect(await subscription).toBeNull();
    expect(f.client.data.auth).toBeUndefined();
  });
  it('bounds initial authentication and never attaches using a late credential result', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let release!: (value: typeof f.auth) => void;
    const tokenCheck = new Promise<typeof f.auth>(resolve => { release = resolve; });
    const initialization = f.authority.authenticateAndAttach(f.client, () => tokenCheck);
    const rejected = expect(initialization).rejects.toThrow('Socket authentication unavailable');
    const subscription = f.authority.authorize(f.client);
    await vi.advanceTimersByTimeAsync(SOCKET_AUTH_TIMEOUT_MS);
    await rejected;
    expect(await subscription).toBeNull();
    release(f.auth);
    await vi.advanceTimersByTimeAsync(0);
    expect(await f.authority.authorize(f.client)).toBeNull();
    expect(f.repo.findOne).not.toHaveBeenCalled();
  });
  it('disconnects exactly at expiry without scheduler module or incoming traffic', async () => {
    vi.useFakeTimers();
    const f = fixture(); f.auth.expiresAt = Date.now() + 500;
    expect(await f.authority.attach(f.client, f.auth)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.client.disconnect).toHaveBeenCalledWith(true);
    expect(await f.authority.authorize(f.client)).toBeNull();
  });
  it('observes shared revocation during idle polling', async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.authority.attach(f.client, f.auth);
    f.repo.findOne.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
    expect(f.client.connected).toBe(false);
  });
  it('fails closed on database timeout and does not revive on a late response', async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.authority.attach(f.client, f.auth);
    let finish: (value: any) => void;
    f.repo.findOne.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const attempt = f.authority.authorize(f.client);
    await vi.advanceTimersByTimeAsync(SOCKET_AUTH_TIMEOUT_MS);
    expect(await attempt).toBeNull();
    finish({ id: 'session' }); await Promise.resolve();
    expect(f.client.data.auth).toBeUndefined();
    expect(f.client.connected).toBe(false);
  });
  it('rechecks broadcasts and suppresses revoked recipients', async () => {
    const f = fixture(); await f.authority.attach(f.client, f.auth);
    await f.authority.emit('room', 'update', { safe: true });
    expect(f.client.emit).toHaveBeenCalledTimes(1);
    f.repo.findOne.mockResolvedValue(null);
    await f.authority.emit('room', 'update', { private: true });
    expect(f.client.emit).toHaveBeenCalledTimes(1);
    f.authority.close();
  });
  it('filters each broadcast against the recipient current role', async () => {
    const f = fixture(); await f.authority.attach(f.client, f.auth);
    await f.authority.emit('room', 'fleet:update', { safe: true }, ['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER']);
    expect(f.client.emit).toHaveBeenCalledTimes(1);
    f.repo.manager.getRepository = (entity: any) => ({ findOne: async () => entity.name === 'AppUser' ? { id: 'user', isActive: true } : entity.name === 'OrganizationMembership' ? { roles: ['DRIVER'] } : null });
    await f.authority.emit('room', 'fleet:update', { private: true }, ['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER']);
    expect(f.client.emit).toHaveBeenCalledTimes(1);
    f.authority.close();
  });
  it('rejects missing expiry and membership removal', async () => {
    const f = fixture();
    expect(await f.authority.attach(f.client, { ...f.auth, expiresAt: undefined })).toBe(false);
    const g = fixture(); await g.authority.attach(g.client, g.auth);
    g.repo.manager.getRepository = () => ({ findOne: async () => null });
    expect(await g.authority.authorize(g.client)).toBeNull();
    expect(g.client.connected).toBe(false);
  });
  it('applies a role downgrade and then disconnects a suspended user', async () => {
    const f = fixture(); await f.authority.attach(f.client, f.auth);
    let active = true;
    f.repo.manager.getRepository = (entity: any) => ({ findOne: async () => entity.name === 'AppUser' ? { isActive: active } : entity.name === 'OrganizationMembership' ? { roles: ['VIEWER'] } : null });
    expect(await f.authority.authorize(f.client)).toMatchObject({ roles: ['VIEWER'] });
    active = false;
    expect(await f.authority.authorize(f.client)).toBeNull();
    expect(f.client.connected).toBe(false);
  });
});
