import { DataSource } from 'typeorm';
import { createRequire } from 'module';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;
describe.skipIf(!url)('public tracking lifetime — real PostgreSQL and signed tokens', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `tracking_${randomUUID().replace(/-/g, '')}`;
  let db: DataSource; let Route: any; let Vehicle: any; let Stop: any; let Telemetry: any; let Link: any;
  let Organization: any; let Access: any; let Session: any; let Log: any; let StaffOps: any; let Job: any; let Customer: any;
  let AppUser: any; let Revocation: any; let staffActor: any; let staffSession: any;
  const operatorId = randomUUID();
  const staffExternalId = `user_${randomUUID()}`;
  let service: any; let lifetime: any; let staff: any; let Lifetime: any; let Service: any;
  let entities: any[];
  const jwt = new JwtService({ secret: 'synthetic-tracking-test-secret-not-production' });
  const options = (entities: any[]) => ({ type: 'postgres' as const, url, schema, entities,
    extra: { options: `-c search_path=${schema},public` } });
  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) throw new Error('Isolated local audit database required');
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Stop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    Telemetry = compiled('modules/tracking/entities/telemetry.entity.js').Telemetry;
    Link = compiled('modules/dispatch/entities/public-tracking-link.entity.js').PublicTrackingLink;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    AppUser = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    StaffOps = compiled('modules/staff-operations/staff-operations.service.js').StaffOperationsService;
    Lifetime = compiled('modules/dispatch/services/public-tracking-lifetime.service.js').PublicTrackingLifetimeService;
    Service = compiled('modules/dispatch/route-runs.service.js').RouteRunsService;
    const baseEntities = [Route, Vehicle, Stop, Telemetry, Organization, AppUser, Access,
      Session, Revocation, Log, Job, Customer];
    const setup = new DataSource(options(baseEntities));
    await setup.initialize();
    await setup.query(`CREATE SCHEMA "${schema}"`);
    await setup.synchronize();
    const Migration = compiled('database/migrations/1763600000000-PublicTrackingLifetime.js').PublicTrackingLifetime1763600000000;
    const runner = setup.createQueryRunner();
    await runner.connect();
    try {
      await new Migration().up(runner);
      // Rehearse rollback on this synthetic schema, then reinstall the real boundary.
      await new Migration().down(runner);
      await new Migration().up(runner);
    } finally { await runner.release(); await setup.destroy(); }
    entities = [...baseEntities, Link];
    db = new DataSource(options(entities)); await db.initialize();
    ({ service, lifetime } = bind(db));
    await db.getRepository(Organization).save({ id: operatorId, name: 'Synthetic Trovan', slug: randomUUID() });
    staffActor = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', authProvider: 'workos', externalId: staffExternalId });
    staffSession = await db.getRepository(Session).save({ userId: staffActor.id,
      organizationId: operatorId, email: staffActor.email, roles: ['OWNER'],
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}` });
    staff = new StaffOps(db, { get: (key: string) =>
      key === 'TROVAN_OPERATOR_ORGANIZATION_ID' ? operatorId :
        key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? staffExternalId : undefined }, {});
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });
  function bind(connection: DataSource) {
    const privacy = new Lifetime(connection.getRepository(Link));
    const routes = Object.assign(Object.create(Service.prototype), {
      routes: connection.getRepository(Route), routeRunStops: connection.getRepository(Stop),
      vehicles: connection.getRepository(Vehicle), telemetry: connection.getRepository(Telemetry),
      jwtService: jwt, publicTrackingLifetime: privacy,
      audit: { record: vi.fn() },
    });
    return { service: routes, lifetime: privacy };
  }
  async function fixture(status = 'in_progress') {
    const organization = await db.getRepository(Organization).save({ name: 'Synthetic tracking customer', slug: randomUUID() });
    const org = organization.id; const driverId = randomUUID();
    const vehicle = await db.getRepository(Vehicle).save({ organizationId: org, make: 'Synthetic', model: 'Van', year: 2026, licensePlate: randomUUID().slice(0, 12) });
    const route = await db.getRepository(Route).save({ organizationId: org, vehicleId: vehicle.id, driverId,
      jobIds: [randomUUID()], status, workflowStatus: status,
      actualStart: status === 'in_progress' ? new Date(Date.now() - 60_000) : null,
    });
    await db.getRepository(Telemetry).save({ vehicleId: vehicle.id, location: { lat: 39.75, lng: -104.99 }, timestamp: new Date() });
    const actor = { organizationId: org, roles: ['DISPATCHER'] };
    const link = await service.createPublicTrackingLink(route.id, actor);
    return { org, driverId, vehicle, route, actor, link, claims: await jwt.verifyAsync(link.token) };
  }
  function assertSummary(result: any, reason?: string) {
    expect(result.locationSharing).toMatchObject({ state: 'summary', ...(reason ? { reason } : {}) });
    expect(result.latestTelemetry).toBeNull(); expect(result.vehicle).toBeNull();
    expect(result.stops).toEqual([]); expect(result.routeRun.vehicleId).toBeNull();
    expect(JSON.stringify(result)).not.toContain('39.75');
  }
  it('shows only fresh active-journey telemetry; pre-start links show no location', async () => {
    const f = await fixture();
    expect((await service.getPublicTracking(f.link.token)).latestTelemetry.latitude).toBe(39.75);
    const persisted = await db.getRepository(Link).findOneByOrFail({ id: f.claims.linkId });
    expect(persisted.summary.latestTelemetry).toBeNull();
    expect(JSON.stringify(persisted.summary)).not.toContain('39.75');
    const planned = await fixture('planned');
    const pending = await service.getPublicTracking(planned.link.token);
    expect(pending.locationSharing.state).toBe('pending'); expect(pending.latestTelemetry).toBeNull();
    await db.getRepository(Telemetry).update({ vehicleId: f.vehicle.id }, { timestamp: new Date(Date.now() - 120_000) });
    expect((await service.getPublicTracking(f.link.token)).latestTelemetry).toBeNull();
    await db.getRepository(Telemetry).update({ vehicleId: f.vehicle.id }, { timestamp: new Date(Date.now() + 60_000) });
    expect((await service.getPublicTracking(f.link.token)).latestTelemetry).toBeNull();
  });
  it.each(['completed', 'cancelled'])('retains a frozen %s summary after reopening and a fresh connection', async status => {
    const f = await fixture();
    await db.getRepository(Route).update(f.route.id, { status, workflowStatus: status,
      completedAt: status === 'completed' ? new Date() : null });
    const summary = await service.getPublicTracking(f.link.token); assertSummary(summary, status);
    expect(summary.routeRun.status).toBe(status); expect(Date.parse(summary.expiresAt)).toBe(Date.parse(f.link.expiresAt));
    await db.getRepository(Route).update(f.route.id, { status: 'in_progress', workflowStatus: 'in_progress', completedAt: null, actualStart: new Date() });
    const connection = new DataSource(options(entities)); await connection.initialize();
    try {
      const Controller = compiled('modules/dispatch/route-runs.controller.js').RouteRunsController;
      const module = await Test.createTestingModule({ controllers: [Controller],
        providers: [{ provide: Service, useValue: bind(connection).service }],
      }).compile();
      const app = module.createNestApplication(); app.setGlobalPrefix('api'); await app.init();
      try {
        const response = await request(app.getHttpServer()).get(`/api/public/tracking/${f.link.token}`).expect(200);
        assertSummary(response.body, status); expect(response.body.routeRun.status).toBe(status);
        expect(response.headers['cache-control']).toContain('no-store');
      } finally { await app.close(); }
    } finally { await connection.destroy(); }
  });
  it.each(['driverId', 'vehicleId', 'organizationId', 'jobIds'])('permanently stops on %s reassignment even if restored', async field => {
    const f = await fixture();
    const replacement = field === 'vehicleId' ? (await fixture()).vehicle.id : field === 'jobIds' ? [randomUUID()] : randomUUID();
    await db.getRepository(Route).update(f.route.id, { [field]: replacement });
    assertSummary(await service.getPublicTracking(f.link.token), 'reassigned');
    await db.getRepository(Route).update(f.route.id, { [field]: f.route[field] });
    assertSummary(await service.getPublicTracking(f.link.token), 'reassigned');
  });
  it('sends a newly issued notification link only to the current locked route membership', async () => {
    const f = await fixture();
    const movedJobId = f.route.jobIds[0];
    const currentJobId = randomUUID();
    await db.getRepository(Route).update(f.route.id, { jobIds: [currentJobId] });
    assertSummary(await service.getPublicTracking(f.link.token), 'reassigned');
    const notifyCustomer = vi.fn(async (_payload: any) => ({ ok: true }));
    Object.assign(service, { notificationsService: { notifyCustomer } });

    await (service as any).notifyRouteJobs(f.route, 'assignment', { expectedServiceAccessVersion: 0 }, f.actor);
    expect(notifyCustomer).toHaveBeenCalledTimes(1);
    const sent = notifyCustomer.mock.calls[0][0];
    expect(sent.jobId).toBe(currentJobId);
    const token = sent.trackingUrl.split('/').at(-1);
    expect((await service.getPublicTracking(token)).latestTelemetry.latitude).toBe(39.75);

    await (service as any).notifyRouteJobs(f.route, 'en_route',
      { jobId: movedJobId, expectedServiceAccessVersion: 0 }, f.actor);
    expect(notifyCustomer).toHaveBeenCalledTimes(1);
  });
  it('does not issue an automatic timed link for a route created before reactivation', async () => {
    const f = await fixture();
    await db.getRepository(Route).update({ id: f.route.id }, {
      createdAt: new Date(Date.now() - 86_400_000),
    });
    await db.getRepository(Access).save({ organizationId: f.org, status: 'active', version: 2,
      changedAt: new Date(Date.now() - 1_000) });
    const before = await db.getRepository(Link).countBy({ routeId: f.route.id });
    const present = vi.fn(async () => ({ ok: true, organization: { id: 'public', name: 'Synthetic' },
      routeRun: { id: 'public-route', status: 'in_progress', workflowStatus: 'in_progress', completedAt: null },
      stops: [], vehicle: null, latestTelemetry: null, expiresAt: new Date(Date.now() + 60_000).toISOString() }));

    await expect(lifetime.issue(f.route.id, f.org, new Date(Date.now() + 60_000), present,
      { automaticTimedNotice: true })).rejects.toThrow('Timed notification no longer eligible');
    expect(await db.getRepository(Link).countBy({ routeId: f.route.id })).toBe(before);
    expect(present).not.toHaveBeenCalled();

    const explicit = await lifetime.issue(f.route.id, f.org, new Date(Date.now() + 60_000), present);
    expect(explicit.link.id).toBeTruthy();
    expect(explicit.serviceAccessVersion).toBe(2);
  });
  it('does not turn a pre-suspension route action into a new link or notice after reactivation', async () => {
    const f = await fixture();
    const before = await db.getRepository(Link).countBy({ routeId: f.route.id });
    let enterAction!: () => void;
    let releaseAction!: () => void;
    const actionEntered = new Promise<void>(resolve => { enterAction = resolve; });
    const actionReleased = new Promise<void>(resolve => { releaseAction = resolve; });
    const action = (service as any).withActiveRouteMutation(f.route.id, f.actor,
      async (current: any, manager: any, serviceAccessVersion: number) => {
        current.dispatchNote = 'Synthetic action committed before service suspension';
        await manager.getRepository(Route).save(current);
        enterAction();
        await actionReleased;
        return serviceAccessVersion;
      });
    await actionEntered;
    const suspension = staff.changeServiceAccess(f.org, staffActor.id, staffSession.id, {
      status: 'suspended', reason: 'Synthetic suspend during route action', expectedVersion: 0,
    });
    try {
      expect(await Promise.race([
        suspension.then(() => 'committed'),
        new Promise(resolve => setTimeout(() => resolve('waiting'), 60)),
      ])).toBe('waiting');
    } finally {
      releaseAction();
    }
    const committedVersion = await action;
    expect(committedVersion).toBe(0);
    await suspension;
    await staff.changeServiceAccess(f.org, staffActor.id, staffSession.id, {
      status: 'active', reason: 'Synthetic reactivate after route action', expectedVersion: 1,
    });
    const notifyCustomer = vi.fn(async () => ({ ok: true }));
    Object.assign(service, { notificationsService: { notifyCustomer } });

    await (service as any).notifyRouteJobs(f.route, 'assignment',
      { expectedServiceAccessVersion: committedVersion }, f.actor);
    expect(notifyCustomer).not.toHaveBeenCalled();

    const fresh = await new DataSource(options(entities)).initialize();
    try {
      expect(await fresh.getRepository(Access).findOneBy({ organizationId: f.org }))
        .toMatchObject({ status: 'active', version: 2 });
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).dispatchNote)
        .toBe('Synthetic action committed before service suspension');
      expect(await fresh.getRepository(Link).countBy({ routeId: f.route.id })).toBe(before);

      await (service as any).notifyRouteJobs(f.route, 'assignment',
        { expectedServiceAccessVersion: 2 }, f.actor);
      expect(await fresh.getRepository(Link).countBy({ routeId: f.route.id })).toBe(before + 1);
      expect(notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
        eventType: 'assignment', expectedServiceAccessVersion: 2,
      }));
    } finally { await fresh.destroy(); }
  });
  it('stops old links when the same vehicle starts a later route, even if the old route was not completed', async () => {
    const f = await fixture();
    await db.getRepository(Route).save({ organizationId: f.org, vehicleId: f.vehicle.id, jobIds: [],
      status: 'in_progress', workflowStatus: 'in_progress', actualStart: new Date() });
    assertSummary(await service.getPublicTracking(f.link.token), 'journey_changed');
    const issuedLate = await service.createPublicTrackingLink(f.route.id, f.actor);
    assertSummary(await service.getPublicTracking(issuedLate.token), 'journey_changed');
  });
  it('stops on vehicle tenant transfer, deletion and explicit scoped revocation', async () => {
    const f = await fixture();
    await db.getRepository(Vehicle).update(f.vehicle.id, { organizationId: randomUUID() });
    await db.getRepository(Vehicle).update(f.vehicle.id, { organizationId: f.org });
    assertSummary(await service.getPublicTracking(f.link.token), 'reassigned');
    const revoked = await fixture();
    await expect(service.revokePublicTrackingLinks(revoked.route.id, { organizationId: randomUUID() })).rejects.toThrow();
    expect((await service.getPublicTracking(revoked.link.token)).locationSharing.state).toBe('active');
    await service.revokePublicTrackingLinks(revoked.route.id, revoked.actor);
    assertSummary(await service.getPublicTracking(revoked.link.token), 'revoked');
    const deleted = await fixture(); await db.getRepository(Route).delete(deleted.route.id);
    assertSummary(await service.getPublicTracking(deleted.link.token), 'unavailable');
  });
  it('rejects expired/tampered/foreign-tenant claims and unbound legacy tokens', async () => {
    const f = await fixture();
    await expect(service.getPublicTracking(`${f.link.token}tampered`)).rejects.toThrow();
    const foreign = await jwt.signAsync({ ...f.claims, organizationId: randomUUID() });
    await expect(service.getPublicTracking(foreign)).rejects.toThrow();
    const expired = await jwt.signAsync({ ...f.claims, exp: Math.floor(Date.now() / 1000) - 1 });
    await expect(service.getPublicTracking(expired)).rejects.toThrow();
    const legacy = await jwt.signAsync({ kind: 'public-tracking', routeId: f.route.id, organizationId: f.org }, { expiresIn: '1h' });
    await expect(service.getPublicTracking(legacy)).rejects.toThrow('expired or unavailable');
    await db.getRepository(Link).update(f.claims.linkId, { expiresAt: new Date(Date.now() - 1) });
    await expect(service.getPublicTracking(f.link.token)).rejects.toThrow('expired');
  });
  it('suspends every old link, denies reads and issuance, and never revives old tokens after reactivation', async () => {
    const active = await fixture();
    const completedVehicle = await db.getRepository(Vehicle).save({ organizationId: active.org,
      make: 'Synthetic', model: 'Van', year: 2026, licensePlate: randomUUID().slice(0, 12) });
    const completedRoute = await db.getRepository(Route).save({ organizationId: active.org,
      vehicleId: completedVehicle.id, jobIds: [randomUUID()], status: 'completed', workflowStatus: 'completed', completedAt: new Date() });
    const completedLink = await service.createPublicTrackingLink(completedRoute.id, active.actor);
    const completedClaims = await jwt.verifyAsync(completedLink.token);
    assertSummary(await service.getPublicTracking(completedLink.token), 'completed');
    const other = await fixture();
    expect((await service.getPublicTracking(active.link.token)).locationSharing.state).toBe('active');
    await staff.changeServiceAccess(active.org, staffActor.id, staffSession.id, {
      status: 'suspended', reason: 'Synthetic suspension of public access', expectedVersion: 0,
    });
    const fresh = await new DataSource(options(entities)).initialize();
    try {
      const Controller = compiled('modules/dispatch/route-runs.controller.js').RouteRunsController;
      const module = await Test.createTestingModule({ controllers: [Controller],
        providers: [{ provide: Service, useValue: bind(fresh).service }],
      }).compile();
      const app = module.createNestApplication(); app.setGlobalPrefix('api'); await app.init();
      try {
        for (const id of [active.claims.linkId, completedClaims.linkId]) {
          expect(await fresh.getRepository(Link).findOneByOrFail({ id })).toMatchObject({
            stopReason: 'service_suspended', locationStoppedAt: expect.any(Date),
          });
        }
        await expect(bind(fresh).service.getPublicTracking(active.link.token)).rejects.toThrow('expired or unavailable');
        await expect(bind(fresh).service.getPublicTracking(completedLink.token)).rejects.toThrow('expired or unavailable');
        await request(app.getHttpServer()).get(`/api/public/tracking/${active.link.token}`).expect(400);
        await expect(service.createPublicTrackingLink(active.route.id, active.actor)).rejects.toThrow('unavailable');
        expect((await service.getPublicTracking(other.link.token)).locationSharing.state).toBe('active');
        await staff.changeServiceAccess(active.org, staffActor.id, staffSession.id, {
          status: 'active', reason: 'Synthetic reactivation of service', expectedVersion: 1,
        });
        await expect(bind(fresh).service.getPublicTracking(active.link.token)).rejects.toThrow('expired or unavailable');
        await expect(bind(fresh).service.getPublicTracking(completedLink.token)).rejects.toThrow('expired or unavailable');
        await request(app.getHttpServer()).get(`/api/public/tracking/${active.link.token}`).expect(400);
        const newLink = await service.createPublicTrackingLink(active.route.id, active.actor);
        expect((await bind(fresh).service.getPublicTracking(newLink.token)).locationSharing.state).toBe('active');
        await request(app.getHttpServer()).get(`/api/public/tracking/${newLink.token}`).expect(200);
      } finally { await app.close(); }
    } finally { await fresh.destroy(); }
  });
  it('rolls back tracking-link revocation if the suspension audit fails', async () => {
    const f = await fixture();
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_tracking_suspend_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'service.suspend' AND NEW.organization_id = '${f.org}' THEN
        RAISE EXCEPTION 'synthetic tracking audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_tracking_suspend_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_tracking_suspend_audit()`);
    try {
      await expect(staff.changeServiceAccess(f.org, staffActor.id, staffSession.id, {
        status: 'suspended', reason: 'Synthetic audit failure and rollback', expectedVersion: 0,
      })).rejects.toThrow('synthetic tracking audit failure');
      expect(await db.getRepository(Access).findOneBy({ organizationId: f.org })).toBeNull();
      expect(await db.getRepository(Link).findOneByOrFail({ id: f.claims.linkId })).toMatchObject({
        stopReason: null, locationStoppedAt: null,
      });
      expect((await service.getPublicTracking(f.link.token)).locationSharing.state).toBe('active');
    } finally {
      await db.query(`DROP TRIGGER reject_tracking_suspend_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_tracking_suspend_audit()`);
    }
  });
  it('waits for a suspension commit before issuing or reading links', async () => {
    const f = await fixture();
    const runner = db.createQueryRunner(); await runner.connect(); await runner.startTransaction();
    try {
      await runner.manager.getRepository(Organization).findOne({ where: { id: f.org }, lock: { mode: 'pessimistic_write' } });
      let readFinished = false; let issueFinished = false;
      const read = service.getPublicTracking(f.link.token).then(
        (value: any) => { readFinished = true; return { value }; },
        (error: Error) => { readFinished = true; return { error }; },
      );
      const issue = service.createPublicTrackingLink(f.route.id, f.actor).then(
        (value: any) => { issueFinished = true; return { value }; },
        (error: Error) => { issueFinished = true; return { error }; },
      );
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(readFinished).toBe(false); expect(issueFinished).toBe(false);
      await runner.manager.getRepository(Access).save({ organizationId: f.org, status: 'suspended', version: 1,
        reason: 'Synthetic concurrent suspension', changedByUserId: randomUUID() });
      await runner.manager.getRepository(Link).update({ organizationId: f.org }, {
        locationStoppedAt: new Date(), stopReason: 'service_suspended',
      });
      await runner.commitTransaction();
      expect((await read).error?.message).toContain('expired or unavailable');
      expect((await issue).error?.message).toContain('unavailable');
    } finally { if (runner.isTransactionActive) await runner.rollbackTransaction(); await runner.release(); }
  });
  it('waits for a concurrent lifecycle commit before serving the old link', async () => {
    const f = await fixture(); const runner = db.createQueryRunner(); await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.getRepository(Route).update(f.route.id, { status: 'completed', workflowStatus: 'completed', completedAt: new Date() });
      let finished = false;
      const read = service.getPublicTracking(f.link.token).then((value: any) => { finished = true; return value; });
      await new Promise(resolve => setTimeout(resolve, 40)); expect(finished).toBe(false);
      await runner.commitTransaction(); assertSummary(await read, 'completed');
    } finally { if (runner.isTransactionActive) await runner.rollbackTransaction(); await runner.release(); }
  });
});
