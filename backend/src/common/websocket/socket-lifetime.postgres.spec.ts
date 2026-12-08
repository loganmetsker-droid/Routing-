import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'http';
import { createRequire } from 'module';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { Server } from 'socket.io';
import { io, type Socket as ClientSocket } from 'socket.io-client';

const url = process.env.TROVAN6_TEST_DATABASE_URL;
describe.skipIf(!url)('two-replica socket authority with real PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const servers: Server[] = [];
  const clients: ClientSocket[] = [];
  const databases: DataSource[] = [];
  const dispatch: any[] = [];
  const tracking: any[] = [];
  const bases: string[] = [];
  let Session: any; let Membership: any; let User: any; let Access: any; let jwt: any;
  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) throw new Error('Isolated local audit database required');
    const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    const DispatchGateway = compiled('modules/dispatch/dispatch.gateway.js').DispatchGateway;
    const TrackingGateway = compiled('modules/tracking/tracking.gateway.js').TrackingGateway;
    jwt = new (require('@nestjs/jwt').JwtService)({ secret: randomUUID() });
    for (let i = 0; i < 2; i++) {
      const db = new DataSource({ type: 'postgres', url, schema: 'trovan6_socket_lifetime', entities: [Session, Membership, User, Access] });
      await db.initialize(); databases.push(db);
      if (i === 0) { await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_socket_lifetime'); await db.synchronize(); }
      const http = createServer();
      const server = new Server(http); servers.push(server);
      const dg = new DispatchGateway(jwt, db.getRepository(Session)); dispatch.push(dg);
      const tg = new TrackingGateway({ getLatestVehicleLocations: async () => [], getVehicleLocationHistory: async () => [{ synthetic: true }] }, jwt, db.getRepository(Session)); tracking.push(tg);
      for (const [name, gateway] of [['dispatch', dg], ['tracking', tg]] as const) {
        const ns = server.of(`/${name}`); gateway.server = ns;
        ns.on('connection', async (socket) => {
          socket.on('disconnect', () => gateway.handleDisconnect(socket));
          await gateway.handleConnection(socket);
          if (!socket.connected) return;
          if (name === 'tracking') socket.on('get:vehicle-history', async (data, ack) => {
            const result = await gateway.handleGetVehicleHistory(socket, data);
            if (result && socket.connected) ack(result);
          });
          socket.emit('ready');
        });
      }
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
      bases.push(`http://127.0.0.1:${(http.address() as any).port}`);
    }
  });
  afterAll(async () => {
    clients.forEach((client) => client.disconnect());
    [...dispatch, ...tracking].forEach((gateway) => gateway.onModuleDestroy());
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await Promise.all(databases.map((db) => db.destroy()));
  });
  async function identity() {
    const userId = randomUUID(); const organizationId = randomUUID();
    await databases[0].getRepository(User).save({ id: userId, email: `${userId}@example.test`, displayName: 'Synthetic socket user', isActive: true });
    await databases[0].getRepository(Membership).save({ userId, organizationId, role: 'DISPATCHER', roles: ['DISPATCHER'] });
    const session = await databases[0].getRepository(Session).save({ userId, organizationId, email: 'socket@example.test', roles: ['DISPATCHER'] });
    return { sub: userId, sid: session.id, organizationId, email: 'socket@example.test', roles: ['DISPATCHER'] };
  }
  async function connect(replica: number, namespace: string, payload: any, expiresIn = 60) {
    const client = io(`${bases[replica]}/${namespace}`, { transports: ['websocket'], reconnection: false, forceNew: true, auth: { token: jwt.sign(payload, { expiresIn }) } });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Socket ready timeout')), 3000);
      client.once('ready', () => { clearTimeout(timeout); resolve(); });
      client.once('connect_error', (error) => { clearTimeout(timeout); reject(error); });
      client.once('disconnect', () => { clearTimeout(timeout); reject(new Error('Disconnected before ready')); });
    });
    return client;
  }
  function disconnected(client: ClientSocket) {
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Revoked socket remained connected')), 3000);
      client.once('disconnect', () => { clearTimeout(timeout); resolve(); });
    });
  }
  it('denies broadcasts on BOTH replicas after revocation through another connection', async () => {
    const payload = await identity();
    const pair = await Promise.all([connect(0, 'dispatch', payload), connect(1, 'dispatch', payload)]);
    const received: unknown[] = []; pair.forEach((client) => client.on('audit:update', (value) => received.push(value)));
    await databases[0].getRepository(Session).update(payload.sid, { revokedAt: new Date() });
    const gone = pair.map(disconnected);
    dispatch.forEach((gateway) => gateway.broadcastDispatchEvent('audit:update', { organizationId: payload.organizationId, private: true }));
    await Promise.all(gone);
    expect(received).toEqual([]);
    await expect(connect(1, 'dispatch', payload)).rejects.toThrow('Disconnected before ready');
    const fresh = await identity();
    expect((await connect(1, 'dispatch', fresh)).connected).toBe(true);
  });
  it('denies history after membership deletion and permits valid tenant history before deletion', async () => {
    const payload = await identity();
    const client = await connect(1, 'tracking', payload);
    const result = await client.timeout(2000).emitWithAck('get:vehicle-history', { vehicleId: randomUUID() });
    expect(result.event).toBe('vehicle:history');
    await databases[0].getRepository(Membership).delete({ userId: payload.sub, organizationId: payload.organizationId });
    const gone = disconnected(client);
    client.emit('get:vehicle-history', { vehicleId: randomUUID() }, () => { throw new Error('Unauthorized history delivered'); });
    await gone;
  });
  it('delivers valid organization broadcasts and disconnects an idle socket at JWT expiry', async () => {
    const payload = await identity();
    const client = await connect(0, 'dispatch', payload, 2);
    const delivered = new Promise<any>((resolve) => client.once('audit:update', resolve));
    dispatch[0].broadcastDispatchEvent('audit:update', { organizationId: payload.organizationId, active: true });
    expect((await delivered).active).toBe(true);
    await disconnected(client);
    expect(client.connected).toBe(false);
  });
});
