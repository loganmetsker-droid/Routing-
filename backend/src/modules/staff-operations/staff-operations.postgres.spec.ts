import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('staff service access with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `trovan6_staff_access_${randomUUID().replace(/-/g, '')}`;
  let db: DataSource;
  let Organization: any; let AppUser: any; let Access: any; let Session: any; let Revocation: any; let Log: any; let Link: any; let Job: any; let Customer: any; let Vehicle: any;
  let StaffOperationsService: any;
  let entities: any[];

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    AppUser = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Link = compiled('modules/dispatch/entities/public-tracking-link.entity.js').PublicTrackingLink;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    StaffOperationsService = compiled('modules/staff-operations/staff-operations.service.js').StaffOperationsService;
    entities = [Organization, AppUser, Access, Session, Revocation, Log, Link, Job, Customer, Vehicle];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture() {
    const organization = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    const operator = await db.getRepository(Organization).save({ name: 'Synthetic Trovan', slug: randomUUID() });
    const externalId = `user_${randomUUID()}`;
    const actor = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic staff', authProvider: 'workos', externalId });
    const staffSession = await db.getRepository(Session).save({ userId: actor.id,
      organizationId: operator.id, email: actor.email, roles: ['OWNER'],
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}` });
    const customerUser = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic customer owner', authProvider: 'workos', externalId: `user_${randomUUID()}` });
    const session = await db.getRepository(Session).save({ userId: customerUser.id,
      organizationId: organization.id, email: customerUser.email, roles: ['OWNER'],
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}` });
    const config = { get: (key: string) => key === 'TROVAN_OPERATOR_ORGANIZATION_ID'
      ? operator.id : key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? externalId : undefined };
    const service = new StaffOperationsService(db, config);
    return { organization, operator, actor, staffSession, customerUser, session, externalId, config, service };
  }

  async function pendingJob(organizationId: string) {
    return db.getRepository(Job).save({ organizationId, customerName: 'Synthetic customer',
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T12:00:00Z') });
  }

  async function vehicle(organizationId: string) {
    return db.getRepository(Vehicle).save({ organizationId, make: 'Synthetic', model: 'Van',
      year: 2026, licensePlate: randomUUID().slice(0, 18) });
  }

  it('persists exact list targets and detail attribution before returning billing evidence', async () => {
    const operator = await db.getRepository(Organization).save({ name: 'Synthetic Trovan', slug: randomUUID() });
    const customer = await db.getRepository(Organization).save({ name: 'Synthetic billed customer', slug: randomUUID() });
    const externalId = `user_${randomUUID()}`;
    const staff = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', authProvider: 'workos', externalId });
    const session = await db.getRepository(Session).save({ userId: staff.id,
      organizationId: operator.id, email: staff.email, roles: ['OWNER'],
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}` });
    const billing = { getStaffBillingEvidence: vi.fn(async () => ({ state: 'paid', source: 'stripe_live', checkedAt: 'now' })) };
    const service = new StaffOperationsService(db, { get: (key: string) =>
      key === 'TROVAN_OPERATOR_ORGANIZATION_ID' ? operator.id :
        key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? externalId : undefined }, billing);
    const list = await service.listOrganizations(staff.id, session.id, undefined, 'staff-list-pg-test');
    expect(list.organizations.map((organization: any) => organization.id)).toContain(customer.id);
    expect(list.organizations.map((organization: any) => organization.id)).not.toContain(operator.id);
    const detail = await service.getOrganizationDetail(customer.id, staff.id, session.id, 'staff-detail-pg-test');
    expect(detail).toMatchObject({ id: customer.id, billing: { state: 'paid', source: 'stripe_live' } });

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const listLog = await fresh.getRepository(Log).findOneByOrFail({ actorId: staff.id,
        action: 'staff.organization.list_read' });
      expect(listLog.newValue).toMatchObject({ actorSessionId: session.id, requestId: 'staff-list-pg-test',
        organizationIds: list.organizations.map((organization: any) => organization.id),
        nextCursor: list.nextCursor });
      const detailLog = await fresh.getRepository(Log).findOneByOrFail({ actorId: staff.id,
        organizationId: customer.id, action: 'staff.organization.detail_read' });
      expect(detailLog.newValue).toMatchObject({ actorSessionId: session.id,
        requestId: 'staff-detail-pg-test', billingEvidenceRequested: true });
    } finally { await fresh.destroy(); }
    expect(billing.getStaffBillingEvidence).toHaveBeenCalledTimes(1);
  });

  it('withholds Stripe detail after the exact staff login is revoked on a fresh connection', async () => {
    const operator = await db.getRepository(Organization).save({ name: 'Synthetic Trovan', slug: randomUUID() });
    const customer = await db.getRepository(Organization).save({ name: 'Synthetic billed customer', slug: randomUUID() });
    const externalId = `user_${randomUUID()}`;
    const staff = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', authProvider: 'workos', externalId });
    const session = await db.getRepository(Session).save({ userId: staff.id,
      organizationId: operator.id, email: staff.email, roles: ['OWNER'],
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}` });
    let notifyProviderStarted!: () => void;
    let finishProvider!: () => void;
    const providerStarted = new Promise<void>((resolve) => { notifyProviderStarted = resolve; });
    const providerFinished = new Promise<void>((resolve) => { finishProvider = resolve; });
    const billing = { getStaffBillingEvidence: vi.fn(async () => {
      notifyProviderStarted();
      await providerFinished;
      return { state: 'paid', source: 'stripe_live' };
    }) };
    const service = new StaffOperationsService(db, { get: (key: string) =>
      key === 'TROVAN_OPERATOR_ORGANIZATION_ID' ? operator.id :
        key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? externalId : undefined }, billing);

    const pending = service.getOrganizationDetail(customer.id, staff.id, session.id, 'staff-revoked-pg-test');
    await providerStarted;
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      await fresh.getRepository(Session).update({ id: session.id }, { revokedAt: new Date() });
      finishProvider();
      await expect(pending).rejects.toThrow('Staff login has expired');
      expect(await fresh.getRepository(Log).findOneBy({ actorId: staff.id,
        organizationId: customer.id, action: 'staff.organization.detail_read' })).toBeTruthy();
    } finally {
      finishProvider();
      await fresh.destroy();
    }
  });

  it('denies an organization list when its staff login is revoked after request admission', async () => {
    const f = await fixture();
    let transactionOpened!: () => void;
    let continueTransaction!: () => void;
    const opened = new Promise<void>((resolve) => { transactionOpened = resolve; });
    const gate = new Promise<void>((resolve) => { continueTransaction = resolve; });
    const source: any = { transaction: (operation: (manager: any) => Promise<unknown>) =>
      db.transaction(async (manager: any) => {
        transactionOpened();
        await gate;
        return operation(manager);
      }) };
    const service = new StaffOperationsService(source, f.config);
    const pending = service.listOrganizations(f.actor.id, f.staffSession.id,
      undefined, 'staff-list-revoked-before-read');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      await opened;
      await fresh.getRepository(Session).update({ id: f.staffSession.id }, { revokedAt: new Date() });
      continueTransaction();
      await expect(pending).rejects.toThrow('Staff login has expired');
      expect(await fresh.getRepository(Log).countBy({ actorId: f.actor.id,
        action: 'staff.organization.list_read' })).toBe(0);
    } finally {
      continueTransaction();
      await fresh.destroy();
    }
  });

  it('holds the staff login through an audited organization-list read before revocation commits', async () => {
    const f = await fixture();
    let auditStarted!: () => void;
    let releaseAudit!: () => void;
    const started = new Promise<void>((resolve) => { auditStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseAudit = resolve; });
    const source: any = { transaction: (operation: (manager: any) => Promise<unknown>) =>
      db.transaction(async (manager: any) => {
        const guarded = new Proxy(manager, { get(target, key) {
          if (key === 'getRepository') return (entity: any) => {
            const repository = target.getRepository(entity);
            if (entity !== Log) return repository;
            return new Proxy(repository, { get(repo, method) {
              if (method === 'save') return async (value: any) => {
                auditStarted();
                await gate;
                return repo.save(value);
              };
              const result = Reflect.get(repo, method);
              return typeof result === 'function' ? result.bind(repo) : result;
            } });
          };
          const result = Reflect.get(target, key);
          return typeof result === 'function' ? result.bind(target) : result;
        } });
        return operation(guarded);
      }) };
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    const writer = fresh.createQueryRunner();
    let pending: Promise<any> | undefined;
    let revocation: Promise<unknown> | undefined;
    try {
      pending = new StaffOperationsService(source, f.config).listOrganizations(
        f.actor.id, f.staffSession.id, undefined, 'staff-list-lock-order');
      await started;
      await writer.connect();
      const writerPid = Number((await writer.query('SELECT pg_backend_pid() AS pid'))[0].pid);
      revocation = writer.manager.getRepository(Session).update(
        { id: f.staffSession.id }, { revokedAt: new Date() });
      let settled = false;
      void revocation.then(() => { settled = true; }, () => { settled = true; });
      let blockedByList = false;
      const deadline = Date.now() + 3000;
      while (!settled && Date.now() < deadline) {
        const [{ blockers }] = await db.query('SELECT pg_blocking_pids($1::int) AS blockers', [writerPid]);
        if (blockers.length > 0) { blockedByList = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blockedByList).toBe(true);
      releaseAudit();
      expect((await pending).organizations.map((organization: any) => organization.id))
        .toContain(f.organization.id);
      await revocation;
      expect((await fresh.getRepository(Session).findOneByOrFail({ id: f.staffSession.id })).revokedAt)
        .toBeInstanceOf(Date);
    } finally {
      releaseAudit();
      await pending?.catch(() => undefined);
      await revocation?.catch(() => undefined);
      if (!writer.isReleased) await writer.release();
      await fresh.destroy();
    }
  });

  it('denies a service toggle if its staff login is revoked after target admission but before the write', async () => {
    const f = await fixture();
    let targetLocked!: () => void;
    let releaseTarget!: () => void;
    const locked = new Promise<void>((resolve) => { targetLocked = resolve; });
    const gate = new Promise<void>((resolve) => { releaseTarget = resolve; });
    const source: any = { transaction: (operation: (manager: any) => Promise<unknown>) =>
      db.transaction(async (manager: any) => {
        const guarded = new Proxy(manager, { get(target, key) {
          if (key === 'getRepository') return (entity: any) => {
            const repository = target.getRepository(entity);
            if (entity !== Organization) return repository;
            return new Proxy(repository, { get(repo, method) {
              if (method === 'findOne') return async (options: any) => {
                const found = await repo.findOne(options);
                targetLocked();
                await gate;
                return found;
              };
              const value = Reflect.get(repo, method);
              return typeof value === 'function' ? value.bind(repo) : value;
            } });
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        return operation(guarded);
      }) };
    const service = new StaffOperationsService(source, f.config);
    const pending = service.changeServiceAccess(f.organization.id, f.actor.id, f.staffSession.id, {
      status: 'suspended', reason: 'Synthetic revoked operator must not suspend', expectedVersion: 0,
    });
    try {
      await locked;
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        await fresh.getRepository(Session).update({ id: f.staffSession.id }, { revokedAt: new Date() });
        releaseTarget();
        await expect(pending).rejects.toThrow('Staff login has expired');
        expect(await fresh.getRepository(Access).findOneBy({ organizationId: f.organization.id })).toBeNull();
        expect(await fresh.getRepository(Log).countBy({ organizationId: f.organization.id,
          action: 'service.suspend' })).toBe(0);
      } finally { await fresh.destroy(); }
    } finally { releaseTarget(); }
  });

  it('does not return a staff read or contact billing when its audit insert fails', async () => {
    const operator = await db.getRepository(Organization).save({ name: 'Synthetic Trovan', slug: randomUUID() });
    const customer = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    const externalId = `user_${randomUUID()}`;
    const staff = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', authProvider: 'workos', externalId });
    const session = await db.getRepository(Session).save({ userId: staff.id,
      organizationId: operator.id, email: staff.email, roles: ['OWNER'],
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}` });
    const billing = { getStaffBillingEvidence: vi.fn(async () => ({ state: 'paid' })) };
    const service = new StaffOperationsService(db, { get: (key: string) =>
      key === 'TROVAN_OPERATOR_ORGANIZATION_ID' ? operator.id :
        key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? externalId : undefined }, billing);
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_staff_read_audit() RETURNS trigger AS $$
      BEGIN IF NEW.actor_id = '${staff.id}' AND NEW.action IN
        ('staff.organization.list_read', 'staff.organization.detail_read') THEN
        RAISE EXCEPTION 'synthetic read audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_staff_read_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_staff_read_audit()`);
    try {
      await expect(service.listOrganizations(staff.id, session.id)).rejects.toThrow('synthetic read audit failure');
      await expect(service.getOrganizationDetail(customer.id, staff.id, session.id))
        .rejects.toThrow('synthetic read audit failure');
      expect(billing.getStaffBillingEvidence).not.toHaveBeenCalled();
      expect(await db.getRepository(Log).countBy({ actorId: staff.id })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_staff_read_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_staff_read_audit()`);
    }
  });

  it('commits suspension, session revocation, and audit; then reactivates without reviving sessions', async () => {
    const f = await fixture();
    await f.service.changeServiceAccess(f.organization.id, f.actor.id, f.staffSession.id, {
      status: 'suspended', reason: 'Synthetic service suspension', expectedVersion: 0,
    });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Access).findOneByOrFail({ organizationId: f.organization.id }))
        .toMatchObject({ status: 'suspended', version: 1, changedByUserId: f.actor.id });
      expect((await fresh.getRepository(Session).findOneByOrFail({ id: f.session.id })).revokedAt).toBeInstanceOf(Date);
      expect(await fresh.getRepository(Log).findOneByOrFail({ organizationId: f.organization.id, action: 'service.suspend' }))
        .toMatchObject({ actorId: f.actor.id,
          newValue: { status: 'suspended', version: 1,
            reason: 'Synthetic service suspension', actorSessionId: f.staffSession.id } });
      await f.service.changeServiceAccess(f.organization.id, f.actor.id, f.staffSession.id, {
        status: 'active', reason: 'Synthetic reactivation approved', expectedVersion: 1,
      });
      expect(await fresh.getRepository(Access).findOneByOrFail({ organizationId: f.organization.id }))
        .toMatchObject({ status: 'active', version: 2 });
      expect((await fresh.getRepository(Session).findOneByOrFail({ id: f.session.id })).revokedAt).toBeInstanceOf(Date);
    } finally { await fresh.destroy(); }
  });

  it('denies another login and a WorkOS-revoked operator without a service or audit write', async () => {
    const f = await fixture();
    const change = { status: 'suspended', reason: 'Synthetic denied operator transition', expectedVersion: 0 };
    await expect(f.service.changeServiceAccess(f.organization.id, f.actor.id, f.session.id, change))
      .rejects.toThrow('Staff login has expired');
    await db.getRepository(Revocation).save({ kind: 'session',
      subjectId: f.staffSession.providerSessionId, eventId: `event_${randomUUID()}`,
      occurredAt: new Date() });
    await expect(f.service.changeServiceAccess(f.organization.id, f.actor.id, f.staffSession.id, change))
      .rejects.toThrow('Provider session has expired');
    expect(await db.getRepository(Access).findOneBy({ organizationId: f.organization.id })).toBeNull();
    expect(await db.getRepository(Log).countBy({ organizationId: f.organization.id,
      action: 'service.suspend' })).toBe(0);
  });

  it('rolls back the status and session revocation when the audit insert fails', async () => {
    const f = await fixture();
    const job = await pendingJob(f.organization.id);
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_staff_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'service.suspend' AND NEW.organization_id = '${f.organization.id}' THEN
        RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_staff_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_staff_audit()`);
    try {
      await expect(f.service.changeServiceAccess(f.organization.id, f.actor.id, f.staffSession.id, {
        status: 'suspended', reason: 'Synthetic service suspension', expectedVersion: 0,
      })).rejects.toThrow('synthetic audit failure');
      expect(await db.getRepository(Access).findOneBy({ organizationId: f.organization.id })).toBeNull();
      expect((await db.getRepository(Session).findOneByOrFail({ id: f.session.id })).revokedAt).toBeNull();
      expect((await db.getRepository(Job).findOneByOrFail({ id: job.id })).autoDispatchHeldAt).toBeNull();
      expect(await db.getRepository(Log).countBy({ organizationId: f.organization.id })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_staff_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_staff_audit()`);
    }
  });

  it('holds old work across suspension and reactivation while allowing newly created and explicit work', async () => {
    const customer = await fixture();
    const other = await fixture();
    const held = await pendingJob(customer.organization.id);
    const foreign = await pendingJob(other.organization.id);
    await vehicle(customer.organization.id);
    await vehicle(other.organization.id);
    await customer.service.changeServiceAccess(customer.organization.id, customer.actor.id, customer.staffSession.id, {
      status: 'suspended', reason: 'Synthetic auto-dispatch hold', expectedVersion: 0,
    });
    const duringSuspension = await pendingJob(customer.organization.id);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    const create = vi.fn(async (_payload: any, actor: any) => ({ id: randomUUID(), organizationId: actor.organizationId }));
    const worker = new (compiled('modules/dispatch/dispatch.worker.js').DispatchWorker)(
      fresh.getRepository(Vehicle), fresh.getRepository(Job), { get: () => 'distance' },
      { create, startRoute: async (id: string, actor: any) => ({ id, organizationId: actor.organizationId }) },
      { emitRouteCreated: vi.fn(), emitVehicleStatusUpdate: vi.fn() },
      { markWorkerRunStarted: vi.fn(), markWorkerRunCompleted: vi.fn(), markWorkerRunFailed: vi.fn(),
        touchWorkerHeartbeat: vi.fn() },
    );
    try {
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: held.id })).autoDispatchHeldAt).toBeInstanceOf(Date);
      await worker.handleAutoDispatch();
      expect(create.mock.calls.map(([_, actor]) => actor.organizationId)).toEqual([other.organization.id]);
      create.mockClear();
      await expect(worker.manualDispatch('distance', customer.organization.id))
        .resolves.toMatchObject({ routesCreated: 0 });
      expect(create).not.toHaveBeenCalled();

      await customer.service.changeServiceAccess(customer.organization.id, customer.actor.id, customer.staffSession.id, {
        status: 'active', reason: 'Synthetic reactivation approved', expectedVersion: 1,
      });
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: duringSuspension.id })).autoDispatchHeldAt)
        .toBeInstanceOf(Date);
      create.mockClear();
      await worker.handleAutoDispatch();
      expect(create.mock.calls.map(([_, actor]) => actor.organizationId)).toEqual([other.organization.id]);

      create.mockClear();
      await worker.manualDispatch('distance', customer.organization.id);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ jobIds: expect.arrayContaining([held.id, duringSuspension.id]) }),
        expect.objectContaining({ organizationId: customer.organization.id }));

      const newJob = await pendingJob(customer.organization.id);
      create.mockClear();
      await worker.handleAutoDispatch();
      const customerCalls = create.mock.calls.filter(([_, actor]) => actor.organizationId === customer.organization.id);
      expect(customerCalls).toHaveLength(1);
      expect(customerCalls[0][0].jobIds).toEqual([newJob.id]);
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: foreign.id })).autoDispatchHeldAt).toBeNull();
    } finally { await fresh.destroy(); }
  });

  it('rehearses the auto-dispatch hold migration up and down in an isolated schema', async () => {
    const migrationSchema = `trovan6_dispatch_hold_${randomUUID().replace(/-/g, '')}`;
    await db.query(`CREATE SCHEMA "${migrationSchema}"`);
    const migrationDb = await new DataSource({ type: 'postgres', url, schema: migrationSchema,
      extra: { options: `-c search_path=${migrationSchema},public` } }).initialize();
    const runner = migrationDb.createQueryRunner();
    try {
      await runner.connect();
      await runner.query('CREATE TABLE "jobs" ("id" uuid PRIMARY KEY)');
      const Migration = compiled('database/migrations/1790038000000-AddAutoDispatchHold.js').AddAutoDispatchHold1790038000000;
      await new Migration().up(runner);
      expect(await runner.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = $1
        AND table_name = 'jobs' AND column_name = 'auto_dispatch_held_at'`, [migrationSchema]))
        .toEqual([{ data_type: 'timestamp with time zone' }]);
      await new Migration().down(runner);
      expect(await runner.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1
        AND table_name = 'jobs' AND column_name = 'auto_dispatch_held_at'`, [migrationSchema]))
        .toEqual([]);
    } finally {
      await runner.release();
      await migrationDb.destroy();
      await db.query(`DROP SCHEMA "${migrationSchema}" CASCADE`);
    }
  });

  it('rehearses the service-access migration up and down in an isolated schema', async () => {
    const migrationSchema = `trovan6_staff_migration_${randomUUID().replace(/-/g, '')}`;
    await db.query(`CREATE SCHEMA "${migrationSchema}"`);
    const migrationDb = await new DataSource({
      type: 'postgres', url, schema: migrationSchema,
      extra: { options: `-c search_path=${migrationSchema},public` },
      entities: [Organization, AppUser],
    }).initialize();
    const runner = migrationDb.createQueryRunner();
    try {
      await migrationDb.synchronize();
      const Migration = compiled('database/migrations/1790035000000-OrganizationServiceAccess.js').OrganizationServiceAccess1790035000000;
      await runner.connect();
      await new Migration().up(runner);
      expect(await runner.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'organization_service_access'
        ORDER BY ordinal_position`, [migrationSchema])).toEqual(expect.arrayContaining([
        { column_name: 'organization_id' }, { column_name: 'status' }, { column_name: 'version' },
        { column_name: 'reason' }, { column_name: 'changed_by_user_id' }, { column_name: 'changed_at' },
      ]));
      await new Migration().down(runner);
      expect(await runner.query(`SELECT to_regclass($1) AS relation`, [`${migrationSchema}.organization_service_access`]))
        .toEqual([{ relation: null }]);
    } finally {
      await runner.release();
      await migrationDb.destroy();
      await db.query(`DROP SCHEMA "${migrationSchema}" CASCADE`);
    }
  });

  it('waits for the suspension lock before a callback can issue a new session', async () => {
    const f = await fixture();
    const AuthService = compiled('modules/auth/auth.service.js').AuthService;
    const auth = new AuthService({ get: () => '1h' }, { signAsync: async () => 'synthetic-jwt' },
      {}, {}, db.getRepository(Session));
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT id FROM "${schema}"."organizations" WHERE id = $1 FOR UPDATE`, [f.organization.id]);
      const login = auth.createApplicationSession({
        id: f.actor.id, email: f.actor.email, role: 'OWNER', roles: ['OWNER'],
        organizationId: f.organization.id,
      }, 'local-config');
      const settledWhileLocked = await Promise.race([
        login.then(() => true, () => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(settledWhileLocked).toBe(false);
      await runner.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
        reason: 'Synthetic suspension while callback waits', changedByUserId: f.actor.id,
      });
      await runner.commitTransaction();
      await expect(login).rejects.toThrow('unavailable');
      expect(await db.getRepository(Session).countBy({ organizationId: f.organization.id })).toBe(1);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('revokes a session issued just before suspension wins the organization lock', async () => {
    const f = await fixture();
    const AuthService = compiled('modules/auth/auth.service.js').AuthService;
    let lockAcquired!: () => void;
    let resumeLogin!: () => void;
    const locked = new Promise<void>((resolve) => { lockAcquired = resolve; });
    const gate = new Promise<void>((resolve) => { resumeLogin = resolve; });
    const sessionRepository = db.getRepository(Session);
    const manager: any = {
      transaction: (operation: (manager: any) => Promise<unknown>) => db.manager.transaction(async (transactional: any) => {
        const guarded = new Proxy(transactional, { get(target, key) {
          if (key === 'getRepository') return (entity: any) => {
            const repository = target.getRepository(entity);
            if (entity !== Organization) return repository;
            return new Proxy(repository, { get(repo, method) {
              if (method === 'findOne') return async (options: any) => {
                const found = await repo.findOne(options);
                lockAcquired();
                await gate;
                return found;
              };
              const value = Reflect.get(repo, method);
              return typeof value === 'function' ? value.bind(repo) : value;
            } });
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        return operation(guarded);
      }),
    };
    const interceptedRepository = new Proxy(sessionRepository, { get(target, key) {
      if (key === 'manager') return manager;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const auth = new AuthService({ get: () => '1h' }, { signAsync: async () => 'synthetic-jwt' },
      {}, {}, interceptedRepository);
    const login = auth.createApplicationSession({
      id: f.actor.id, email: f.actor.email, role: 'OWNER', roles: ['OWNER'],
      organizationId: f.organization.id,
    }, 'local-config');
    try {
      await locked;
      const suspend = f.service.changeServiceAccess(f.organization.id, f.actor.id, f.staffSession.id, {
        status: 'suspended', reason: 'Synthetic suspension after login lock', expectedVersion: 0,
      });
      resumeLogin();
      await expect(login).resolves.toMatchObject({ accessToken: 'synthetic-jwt' });
      await expect(suspend).resolves.toMatchObject({ status: 'suspended' });
      const sessions = await db.getRepository(Session).findBy({ organizationId: f.organization.id });
      expect(sessions).toHaveLength(2);
      expect(sessions.every((session: any) => session.revokedAt instanceof Date)).toBe(true);
    } finally { resumeLogin(); }
  });
});
