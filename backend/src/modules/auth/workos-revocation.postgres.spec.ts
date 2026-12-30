import { DataSource } from 'typeorm';
import { createRequire } from 'module';
import { join } from 'path';
import { randomUUID, createHmac } from 'crypto';

const url = process.env.TROVAN6_TEST_DATABASE_URL;
describe.skipIf(!url)('WorkOS durable revocation with real PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  let db: DataSource; let Session: any; let User: any; let Membership: any; let Organization: any; let Revocation: any; let Access: any;
  let receiver: any; let strategy: any;
  const secret = 'synthetic-test-signing-secret';
  const schema = 'trovan6_workos_revocation';
  const extra = { options: '-c search_path=trovan6_workos_revocation,public' };
  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) throw new Error('Isolated local audit database required');
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    db = new DataSource({ type: 'postgres', url, schema, extra, entities: [Session, User, Organization, Membership, Revocation, Access] });
    await db.initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_workos_revocation');
    // Isolate schema synchronization and raw migration SQL from the migrated public schema.
    await db.synchronize();
    const repo = db.getRepository(Session);
    const Controller = compiled('modules/auth/workos-webhook.controller.js').WorkosWebhookController;
    receiver = new Controller({ get: (key: string) => ({
      WORKOS_WEBHOOK_SECRET: secret,
      WORKOS_CLIENT_ID: 'client_customer',
      STAFF_WORKOS_CLIENT_ID: 'client_staff',
    } as Record<string, string>)[key] }, repo);
    const Strategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    strategy = Object.assign(Object.create(Strategy.prototype), { authSessions: repo });
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });
  async function identity(role = 'VIEWER') {
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`, displayName: 'Synthetic user', authProvider: 'workos', externalId: `user_${randomUUID()}`, isActive: true });
    const org = await db.getRepository(Organization).save({ name: 'Synthetic tenant', slug: randomUUID(), settings: { identity: { workosOrganizationId: `org_${randomUUID()}` } } });
    await db.getRepository(Membership).save({ userId: user.id, organizationId: org.id, role, roles: [role] });
    const providerSessionId = `session_${randomUUID()}`;
    const session = await db.getRepository(Session).save({ userId: user.id, organizationId: org.id, email: user.email, authProvider: 'workos', providerSessionId, roles: ['ADMIN'] });
    return { user, org, session, payload: { sub: user.id, organizationId: org.id, email: user.email, sid: session.id, roles: ['ADMIN'] } };
  }
  async function event(type: string, subjectId: string, created = new Date(), clientId = 'client_customer') {
    const raw = Buffer.from(JSON.stringify({ id: `event_${randomUUID()}`, event: type, created_at: created.toISOString(), data: { id: subjectId }, context: { client_id: clientId } }));
    const timestamp = Date.now();
    const signature = createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest('hex');
    return receiver.receive({ rawBody: raw }, `t=${timestamp},v1=${signature}`);
  }
  it('revokes the copied token, preserves another session and handles concurrent duplicates', async () => {
    const own = await identity(); const other = await identity();
    expect(await strategy.validate({}, own.payload)).toMatchObject({ roles: ['VIEWER'] });
    await Promise.all([event('session.revoked', own.session.providerSessionId), event('session.revoked', own.session.providerSessionId)]);
    await expect(strategy.validate({}, own.payload)).rejects.toThrow('expired');
    expect(await strategy.validate({}, other.payload)).toMatchObject({ userId: other.user.id });
    expect(await db.getRepository(Revocation).countBy({ kind: 'session', subjectId: own.session.providerSessionId })).toBe(1);
  });
  it('rejects a revoked staff-application session on a fresh database connection', async () => {
    const staff = await identity('OWNER');
    const staffPayload = { ...staff.payload, authAudience: 'staff' };
    expect(await strategy.validate({}, staffPayload)).toMatchObject({ userId: staff.user.id, authAudience: 'staff', roles: ['OWNER'] });

    await expect(event('session.revoked', staff.session.providerSessionId, new Date(), 'client_unknown')).rejects.toThrow('Unexpected WorkOS client');
    expect(await strategy.validate({}, staffPayload)).toMatchObject({ userId: staff.user.id });
    expect(await db.getRepository(Revocation).countBy({ kind: 'session', subjectId: staff.session.providerSessionId })).toBe(0);

    await event('session.revoked', staff.session.providerSessionId, new Date(), 'client_staff');
    await expect(strategy.validate({}, staffPayload)).rejects.toThrow('expired');
    const connection = new DataSource({ type: 'postgres', url, schema, extra, entities: [Session, User, Membership, Revocation, Access] });
    await connection.initialize();
    try {
      const freshStrategy = Object.assign(Object.create(Object.getPrototypeOf(strategy)), { authSessions: connection.getRepository(Session) });
      await expect(freshStrategy.validate({}, staffPayload)).rejects.toThrow('expired');
    } finally { await connection.destroy(); }
  });
  it('a persisted deny survives a later session insert and a fresh database connection', async () => {
    const f = await identity(); const late = `session_${randomUUID()}`;
    await event('session.revoked', late);
    await db.getRepository(Session).update({ id: f.session.id }, { providerSessionId: late });
    const connection = new DataSource({ type: 'postgres', url, schema, extra, entities: [Session, User, Membership, Revocation, Access] });
    await connection.initialize();
    try {
      const freshStrategy = Object.assign(Object.create(Object.getPrototypeOf(strategy)), { authSessions: connection.getRepository(Session) });
      await expect(freshStrategy.validate({}, f.payload)).rejects.toThrow('expired');
    } finally { await connection.destroy(); }
  });
  it('deleted provider users stay denied after older creation events without changing local roles', async () => {
    const f = await identity();
    await event('user.deleted', f.user.externalId);
    await event('user.created', f.user.externalId, new Date(Date.now() - 60000));
    await expect(strategy.validate({}, f.payload)).rejects.toThrow();
    expect((await db.getRepository(User).findOneByOrFail({ id: f.user.id })).isActive).toBe(false);
    expect((await db.getRepository(Membership).findOneByOrFail({ userId: f.user.id })).roles).toEqual(['VIEWER']);
  });
  it('rehearses both migrations up/down and rejects conflicting WorkOS identities', async () => {
    const Unique = compiled('database/migrations/1763400000000-UniqueWorkosIdentityBindings.js').UniqueWorkosIdentityBindings1763400000000;
    const Revocations = compiled('database/migrations/1763500000000-WorkosRevocations.js').WorkosRevocations1763500000000;
    const runner = db.createQueryRunner(); await runner.connect();
    try {
      await new Unique().up(runner);
      const f = await identity();
      await expect(db.getRepository(User).save({ ...f.user, id: randomUUID(), email: `${randomUUID()}@example.test` })).rejects.toThrow('duplicate');
      await expect(db.getRepository(Organization).save({ ...f.org, id: randomUUID(), slug: randomUUID() })).rejects.toThrow('duplicate');
      await new Unique().down(runner);
      // Roll back the rehearsal: no persisted deny evidence is discarded.
      await runner.startTransaction();
      await new Revocations().down(runner); await new Revocations().up(runner);
      await runner.rollbackTransaction();
    } finally { if (runner.isTransactionActive) await runner.rollbackTransaction(); await runner.release(); }
  });
});
