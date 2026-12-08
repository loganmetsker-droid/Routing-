import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('customer notifications and service suspension — isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `notification_${randomUUID().replace(/-/g, '')}`;
  const operatorId = randomUUID();
  let db: DataSource;
  let entities: any[];
  let Organization: any; let Access: any; let Customer: any; let Job: any;
  let Delivery: any; let Session: any; let Link: any; let Log: any; let AppUser: any; let Revocation: any;
  let staffActor: any; let staffSession: any; let staffExternalId: string;
  let NotificationsService: any; let StaffOperationsService: any;
  const options = () => ({ type: 'postgres' as const, url, schema, entities,
    extra: { options: `-c search_path=${schema},public` } });

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Isolated local audit database required');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Delivery = compiled('modules/notifications/entities/notification-delivery.entity.js').NotificationDelivery;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    AppUser = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Link = compiled('modules/dispatch/entities/public-tracking-link.entity.js').PublicTrackingLink;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    NotificationsService = compiled('modules/notifications/notifications.service.js').NotificationsService;
    StaffOperationsService = compiled('modules/staff-operations/staff-operations.service.js').StaffOperationsService;
    entities = [Organization, AppUser, Access, Customer, Job, Delivery, Session, Revocation, Link, Log];
    const setup = await new DataSource(options()).initialize();
    await setup.query(`CREATE SCHEMA "${schema}"`);
    await setup.synchronize();
    await setup.destroy();
    db = await new DataSource(options()).initialize();
    await db.getRepository(Organization).save({ id: operatorId, name: 'Synthetic Trovan', slug: randomUUID() });
    staffExternalId = `user_${randomUUID()}`;
    staffActor = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', authProvider: 'workos', externalId: staffExternalId });
    staffSession = await db.getRepository(Session).save({ userId: staffActor.id,
      organizationId: operatorId, email: staffActor.email, roles: ['OWNER'],
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}` });
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  function notificationService(connection = db, deliveryRepository = connection.getRepository(Delivery)) {
    const config = { get: (key: string, fallback?: string) => ({
      POSTMARK_SERVER_TOKEN: 'synthetic-postmark-token',
      POSTMARK_FROM_EMAIL: 'sender@example.test',
    })[key] ?? fallback };
    return new NotificationsService(deliveryRepository, connection.getRepository(Job),
      connection.getRepository(Customer), connection.getRepository(Organization), config);
  }
  function staffService() {
    return new StaffOperationsService(db, { get: (key: string) =>
      key === 'TROVAN_OPERATOR_ORGANIZATION_ID' ? operatorId :
        key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? staffExternalId : undefined }, {});
  }
  async function fixture() {
    const organization = await db.getRepository(Organization).save({
      name: 'Synthetic notification organization', slug: randomUUID(),
    });
    const customer = await db.getRepository(Customer).save({
      organizationId: organization.id, name: 'Synthetic recipient', email: 'customer@example.test',
    });
    const job = await db.getRepository(Job).save({
      organizationId: organization.id, customerId: customer.id,
      customerName: customer.name, customerEmail: customer.email,
      pickupAddress: 'Synthetic origin', deliveryAddress: 'Synthetic destination',
      timeWindowStart: new Date(), timeWindowEnd: new Date(Date.now() + 60_000),
    });
    return { organization, customer, job, routeId: randomUUID() };
  }
  const input = (f: Awaited<ReturnType<typeof fixture>>, eventType = 'en_route') => ({
    organizationId: f.organization.id, routeId: f.routeId, jobId: f.job.id, eventType,
  });
  const accepted = () => ({ ok: true, status: 200, json: async () => ({ MessageID: randomUUID() }) });

  it('skips suspended sends, never replays them on reactivation, and leaves another tenant active', async () => {
    const f = await fixture(); const other = await fixture();
    const fetchMock = vi.fn(async () => accepted()); vi.stubGlobal('fetch', fetchMock);
    await staffService().changeServiceAccess(f.organization.id, staffActor.id, staffSession.id, {
      status: 'suspended', expectedVersion: 0, reason: 'Synthetic suspension before notification',
    });
    const skipped = await notificationService().notifyCustomer(input(f));
    expect(skipped.map((row: any) => row.status)).toEqual(['SKIPPED', 'SKIPPED']);
    expect(fetchMock).not.toHaveBeenCalled();
    await staffService().changeServiceAccess(f.organization.id, staffActor.id, staffSession.id, {
      status: 'active', expectedVersion: 1, reason: 'Synthetic service reactivation',
    });
    expect((await notificationService().notifyCustomer(input(f))).map((row: any) => row.status))
      .toEqual(['SKIPPED', 'SKIPPED']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await notificationService().notifyCustomer(input(other)))[0].status).toBe('SENT');
    expect((await notificationService().notifyCustomer(input(f, 'delivered')))[0].status).toBe('SENT');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not send a timed notice issued under an older service-access version', async () => {
    const f = await fixture();
    const fetchMock = vi.fn(async () => accepted()); vi.stubGlobal('fetch', fetchMock);
    await staffService().changeServiceAccess(f.organization.id, staffActor.id, staffSession.id, {
      status: 'suspended', expectedVersion: 0, reason: 'Synthetic pause between link and send',
    });
    await staffService().changeServiceAccess(f.organization.id, staffActor.id, staffSession.id, {
      status: 'active', expectedVersion: 1, reason: 'Synthetic reactivation before send',
    });

    const stale = await notificationService().notifyCustomer({ ...input(f), expectedServiceAccessVersion: 0 });
    expect(stale.map((row: any) => row.status)).toEqual(['SKIPPED', 'SKIPPED']);
    expect(fetchMock).not.toHaveBeenCalled();

    const fresh = await notificationService().notifyCustomer({ ...input(f, 'delivered'), expectedServiceAccessVersion: 2 });
    expect(fresh[0].status).toBe('SENT');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves an uncertain provider outcome durably and never retries the one-time event', async () => {
    const f = await fixture();
    const fetchMock = vi.fn(async () => { throw new Error('Synthetic connection dropped after POST'); });
    vi.stubGlobal('fetch', fetchMock);
    const first = await notificationService().notifyCustomer(input(f));
    expect(first[0]).toMatchObject({ status: 'UNKNOWN', providerMessageId: null });
    expect((await notificationService().getOverview(f.organization.id)).unconfirmedLast24Hours).toBe(1);
    const fresh = await new DataSource(options()).initialize();
    try {
      expect(await fresh.getRepository(Delivery).findOneByOrFail({ id: first[0].id }))
        .toMatchObject({ status: 'UNKNOWN', providerMessageId: null });
      const repeated = await notificationService(fresh).notifyCustomer(input(f));
      expect(repeated[0].id).toBe(first[0].id);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { await fresh.destroy(); }
  });

  it('deduplicates two concurrent claims for the same one-time event', async () => {
    const f = await fixture();
    const fetchMock = vi.fn(async () => accepted()); vi.stubGlobal('fetch', fetchMock);
    const [first, second] = await Promise.all([
      notificationService().notifyCustomer(input(f)),
      notificationService().notifyCustomer(input(f)),
    ]);
    expect(first[0].id).toBe(second[0].id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await db.getRepository(Delivery).countBy({ organizationId: f.organization.id })).toBe(2);
  });

  it('waits for a suspension transaction before reserving a send', async () => {
    const f = await fixture();
    const fetchMock = vi.fn(async () => accepted()); vi.stubGlobal('fetch', fetchMock);
    const runner = db.createQueryRunner(); await runner.connect(); await runner.startTransaction();
    try {
      await runner.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await runner.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
        reason: 'Synthetic suspension pending commit', changedByUserId: randomUUID(),
      });
      let settled = false;
      const sending = notificationService().notifyCustomer(input(f))
        .then((result: any) => { settled = true; return result; });
      expect(await Promise.race([sending.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))])).toBe(false);
      expect(settled).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      await runner.commitTransaction();
      expect((await sending).map((row: any) => row.status)).toEqual(['SKIPPED', 'SKIPPED']);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('retains a provider receipt when a send wins the lock before suspension', async () => {
    const f = await fixture();
    let started!: () => void; let release!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const messageId = randomUUID();
    vi.stubGlobal('fetch', vi.fn(async () => {
      started(); await gate;
      return { ok: true, status: 200, json: async () => ({ MessageID: messageId }) };
    }));
    const sending = notificationService().notifyCustomer(input(f));
    await began;
    let suspended = false;
    const suspension = staffService().changeServiceAccess(f.organization.id, staffActor.id, staffSession.id, {
      status: 'suspended', expectedVersion: 0, reason: 'Synthetic suspension racing provider send',
    }).then(() => { suspended = true; });
    expect(await Promise.race([suspension.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))])).toBe(false);
    expect(suspended).toBe(false);
    release();
    const result = await sending; await suspension;
    const fresh = await new DataSource(options()).initialize();
    try {
      expect(await fresh.getRepository(Delivery).findOneByOrFail({ id: result[0].id }))
        .toMatchObject({ status: 'SENT', providerMessageId: messageId, sentAt: expect.any(Date) });
      expect(await fresh.getRepository(Access).findOneByOrFail({ organizationId: f.organization.id }))
        .toMatchObject({ status: 'suspended', version: 1 });
    } finally { await fresh.destroy(); }
  });

  it('does not send a reserved attempt after suspension and reactivation change its service version', async () => {
    const f = await fixture();
    const fetchMock = vi.fn(async () => accepted()); vi.stubGlobal('fetch', fetchMock);
    let claimed!: () => void; let release!: () => void;
    const claim = new Promise<void>((resolve) => { claimed = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let transactionCount = 0;
    const repository = db.getRepository(Delivery);
    const intercepted = new Proxy(repository, { get(target, key) {
      if (key === 'manager') return { transaction: async (work: any) => {
        const result = await db.manager.transaction(work);
        if (++transactionCount === 1) { claimed(); await gate; }
        return result;
      } };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const sending = notificationService(db, intercepted).notifyCustomer(input(f));
    await claim;
    await staffService().changeServiceAccess(f.organization.id, staffActor.id, staffSession.id, {
      status: 'suspended', expectedVersion: 0, reason: 'Synthetic suspend after claim',
    });
    await staffService().changeServiceAccess(f.organization.id, staffActor.id, staffSession.id, {
      status: 'active', expectedVersion: 1, reason: 'Synthetic reactivate after claim',
    });
    release();
    const result = await sending;
    expect(result.map((row: any) => row.status)).toEqual(['SKIPPED', 'SKIPPED']);
    expect(fetchMock).not.toHaveBeenCalled();
    const fresh = await new DataSource(options()).initialize();
    try {
      expect((await fresh.getRepository(Delivery).findBy({ organizationId: f.organization.id }))
        .every((row: any) => row.status === 'SKIPPED')).toBe(true);
    } finally { await fresh.destroy(); }
  });
});
