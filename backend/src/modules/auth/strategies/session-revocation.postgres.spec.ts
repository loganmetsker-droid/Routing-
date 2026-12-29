import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { createRequire } from 'module';
import { join } from 'path';
import { JwtStrategy } from './jwt.strategy';
import { authenticateSocket } from '../../../common/websocket/socket-auth.util';

const url = process.env.TROVAN6_TEST_DATABASE_URL;
describe.skipIf(!url)('PostgreSQL session revocation concurrency', () => {
  let database: DataSource;
  let AuthSession: any;
  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    // Use Nest's compiled decorator metadata, not Vitest's TS transform metadata.
    AuthSession = createRequire(join(process.cwd(), 'package.json'))(join(process.cwd(), 'dist/backend/src/modules/auth/entities/auth-session.entity.js')).AuthSession;
    database = new DataSource({ type: 'postgres', url, schema: 'trovan6_sessions', entities: [AuthSession], synchronize: false });
    await database.initialize();
    await database.query('CREATE SCHEMA IF NOT EXISTS trovan6_sessions');
    await database.synchronize();
  });
  afterAll(async () => { if (database?.isInitialized) await database.destroy(); });

  for (const transport of ['http', 'socket']) {
    it(`${transport} refuses a stale session after a second connection revokes it`, async () => {
      const repo = database.getRepository<any>(AuthSession);
      const session = await repo.save(repo.create({ userId: randomUUID(), organizationId: randomUUID(),
        email: 'audit@example.test', roles: ['DISPATCHER'], revokedAt: null }));
      let markRead!: () => void;
      let resume!: () => void;
      const read = new Promise<void>((resolve) => { markRead = resolve; });
      const gate = new Promise<void>((resolve) => { resume = resolve; });
      const intercepted = {
        findOne: async (options: any) => {
          const snapshot = await repo.findOne(options);
          markRead();
          await gate;
          return snapshot;
        },
        update: repo.update.bind(repo),
      };
      const payload = { sub: session.userId, sid: session.id, email: session.email, organizationId: session.organizationId };
      const strategy = Object.assign(Object.create(JwtStrategy.prototype), {
        configService: { get: () => 'true' }, authSessions: intercepted,
      });
      const attempt = transport === 'http' ? strategy.validate({}, payload) : authenticateSocket(
        { verifyAsync: async () => payload } as any,
        { handshake: { auth: { token: 'synthetic' }, headers: {}, query: {} } } as any,
        intercepted,
      );
      const assertion = expect(attempt).rejects.toThrow('expired');
      await read;
      const secondConnection = database.createQueryRunner();
      try {
        await secondConnection.connect();
        await secondConnection.query('UPDATE trovan6_sessions.auth_sessions SET revoked_at = NOW() WHERE id = $1', [session.id]);
      } finally {
        resume();
        await secondConnection.release();
      }
      await assertion;
      expect((await repo.findOneByOrFail({ id: session.id })).revokedAt).toBeInstanceOf(Date);
    });
  }
});
