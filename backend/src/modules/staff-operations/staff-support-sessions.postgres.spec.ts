import { randomUUID } from 'node:crypto';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('staff support-session persistence with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_staff_support_sessions';
  let db: DataSource;
  let Organization: any; let AppUser: any; let AuthSession: any;
  let Access: any; let Support: any; let Log: any; let Revocation: any; let Service: any;
  let Job: any; let Customer: any; let Route: any; let RunStop: any; let Vehicle: any; let Driver: any; let DispatchException: any;
  let Version: any; let Event: any; let Reroute: any; let DispatchService: any;
  let ApiKey: any; let Endpoint: any; let Delivery: any; let PlatformService: any;
  let entities: any[];

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    AppUser = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    AuthSession = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    Support = compiled('modules/staff-operations/entities/staff-support-session.entity.js').StaffSupportSession;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    RunStop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    DispatchException = compiled('modules/dispatch/entities/dispatch-exception.entity.js').DispatchException;
    Version = compiled('modules/dispatch/entities/route-version.entity.js').RouteVersion;
    Event = compiled('modules/dispatch/entities/dispatch-event.entity.js').DispatchEvent;
    Reroute = compiled('modules/dispatch/entities/reroute-request.entity.js').RerouteRequest;
    DispatchService = compiled('modules/dispatch/dispatch.service.js').DispatchService;
    ApiKey = compiled('modules/platform/entities/api-key.entity.js').ApiKey;
    Endpoint = compiled('modules/platform/entities/webhook-endpoint.entity.js').WebhookEndpoint;
    Delivery = compiled('modules/platform/entities/webhook-delivery.entity.js').WebhookDelivery;
    PlatformService = compiled('modules/platform/platform.service.js').PlatformService;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Service = compiled('modules/staff-operations/staff-support-sessions.service.js').StaffSupportSessionsService;
    const Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    entities = [Organization, AppUser, AuthSession, Access, Support, Log, Revocation, Job, Customer, Route, RunStop, Vehicle, Driver, Shift,
      DispatchException, Version, Event, Reroute, ApiKey, Endpoint, Delivery];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  function dispatchService() {
    const repo = (entity: any) => db.getRepository(entity);
    const config = { get: (key: string, fallback?: unknown) => key === 'ROUTING_SERVICE_URL'
      ? 'http://127.0.0.1:1' : key === 'DISPATCH_EVENT_RETENTION_DAYS' ? '0' : fallback };
    const Presentation = compiled('modules/dispatch/services/dispatch-presentation.service.js').DispatchPresentationService;
    const Events = compiled('modules/dispatch/services/dispatch-events.service.js').DispatchEventsService;
    const Versioning = compiled('modules/dispatch/services/route-versioning.service.js').RouteVersioningService;
    const Optimizer = compiled('modules/dispatch/services/dispatch-optimizer-state.service.js').DispatchOptimizerStateService;
    const presentation = new Presentation();
    const events = new Events(repo(Event), config);
    const versioning = new Versioning(repo(Route), repo(Version), events, presentation);
    const optimizer = new Optimizer(repo(Event), events);
    return new DispatchService(repo(Route), repo(Vehicle), repo(Driver), repo(Job), repo(Reroute),
      repo(Event), repo(Version), { post: vi.fn() }, config, { emitRouteUpdated: vi.fn() },
      {}, events, presentation, versioning, optimizer);
  }

  async function fixture(writesEnabled = false) {
    const operator = await db.getRepository(Organization).save({ name: 'Synthetic Trovan', slug: randomUUID() });
    const customer = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID(),
      serviceTimezone: 'America/Denver', settings: { dispatchLabel: 'Do not expose this setting' } });
    const actor = await db.getRepository(AppUser).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic staff', authProvider: 'workos', externalId: `workos-${randomUUID()}` });
    const auth = await db.getRepository(AuthSession).save({ userId: actor.id, organizationId: operator.id,
      email: actor.email, authProvider: 'workos', providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    const platform = new PlatformService(db.getRepository(ApiKey), db.getRepository(Endpoint),
      db.getRepository(Delivery), { get: (_key: string, fallback: unknown) => fallback });
    const service = new Service(db, { get: (key: string) => ({
      TROVAN_OPERATOR_ORGANIZATION_ID: operator.id,
      TROVAN_OPERATOR_WORKOS_USER_IDS: actor.externalId,
      TROVAN_SUPPORT_READS_ENABLED: 'true',
      TROVAN_SUPPORT_WRITES_ENABLED: writesEnabled ? 'true' : 'false',
    })[key] }, platform, dispatchService());
    return { operator, customer, actor, auth, service, platform };
  }

  const input = (organizationId: string) => ({ organizationId,
    reason: 'Investigating customer-reported route issue', ticketReference: 'SUP-101' });

  const verifiedRouteData = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };
  async function assignmentFixture(f: Awaited<ReturnType<typeof fixture>>) {
    const vehicle = await db.getRepository(Vehicle).save({ organizationId: f.customer.id,
      make: 'Synthetic', model: 'Van', year: 2026, licensePlate: `TEST-${randomUUID().slice(0, 8)}` });
    const driver = await db.getRepository(Driver).save({ organizationId: f.customer.id,
      firstName: 'Test', lastName: 'Driver', email: `${randomUUID()}@example.test`, phone: '555-0101',
      licenseNumber: `TEST-${randomUUID()}`, licenseExpiryDate: new Date('2031-01-01') });
    const job = await db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), f.customer.id),
      customerName: 'Synthetic assignment job', pickupAddress: 'Synthetic pickup',
      deliveryAddress: 'Synthetic delivery', timeWindowStart: new Date('2030-01-01T12:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T14:00:00Z') });
    const route = await db.getRepository(Route).save({ organizationId: f.customer.id,
      vehicleId: vehicle.id, jobIds: [job.id], jobCount: 1, routeData: {
        ...verifiedRouteData, cargoInputs: testCargoInputs([job.id], f.customer.id) } });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const dto = { driverId: driver.id, expectedUpdatedAt: route.updatedAt.toISOString() };
    return { vehicle, driver, job, route, started, dto };
  }

  it('pages only the originating support session activity and never returns audit values', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await f.service.readOrganizationProfile(started.id, f.customer.id, f.actor.id,
      f.auth.id, started.capabilityToken);
    const other = await db.getRepository(Organization).save({ name: 'Other synthetic customer', slug: randomUUID() });
    const otherSession = await f.service.start(f.actor.id, f.auth.id, input(other.id));
    const sameMillisecond = new Date();
    const activity = Array.from({ length: 52 }, () => ({
      organizationId: f.customer.id, actorId: f.actor.id, actorType: 'trovan_operator',
      entityType: 'customer', entityId: randomUUID(), action: 'support_customer.rename',
      source: 'staff_operations', createdAt: sameMillisecond,
      previousValue: { secret: 'not-for-support-summary' },
      newValue: { supportSessionId: started.id, secret: 'not-for-support-summary' },
    }));
    await db.getRepository(Log).save(activity);
    await db.getRepository(Log).save([
      { ...activity[0], id: randomUUID(), organizationId: other.id },
      { ...activity[0], id: randomUUID(), actorId: otherSession.id },
      { ...activity[0], id: randomUUID(), newValue: { supportSessionId: otherSession.id } },
      { ...activity[0], id: randomUUID(), action: 'unreviewed.support_action' },
    ]);
    const first = await f.service.readActivity(started.id, f.customer.id, f.actor.id,
      f.auth.id, started.capabilityToken, 'activity-page-one');
    expect(first.activity).toHaveLength(50);
    expect(first.limit).toBe(50);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(first.supportSession.id).toBe(started.id);
    const second = await f.service.readActivity(started.id, f.customer.id, f.actor.id,
      f.auth.id, started.capabilityToken, 'activity-page-two', first.nextCursor);
    const all = [...first.activity, ...second.activity];
    expect(all).toHaveLength(54);
    expect(new Set(all.map((item: any) => item.id)).size).toBe(54);
    expect(second.nextCursor).toBeNull();
    expect(all.map((item: any) => item.action)).toContain('support_session.start');
    expect(all.map((item: any) => item.action)).toContain('support_session.read_organization_profile');
    for (const entry of all) {
      expect(Object.keys(entry).sort()).toEqual(['action', 'actorId', 'createdAt', 'entityId', 'entityType', 'id']);
      expect(JSON.stringify(entry)).not.toContain('not-for-support-summary');
      expect(entry.actorId).toBe(f.actor.id);
    }
    const reads = await db.getRepository(Log).find({ where: { entityId: started.id,
      action: 'support_session.read_activity' }, order: { createdAt: 'ASC' } });
    expect(reads).toHaveLength(2);
    expect(reads[1].newValue).toMatchObject({ requestId: 'activity-page-two', continued: true });
  });

  it('denies wrong target, staff session, capability, expiry and suspension before activity disclosure', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const foreign = await db.getRepository(Organization).save({ name: 'Foreign synthetic', slug: randomUUID() });
    const read = (target = f.customer.id, auth = f.auth.id, capability = started.capabilityToken,
      after?: string) => f.service.readActivity(started.id, target, f.actor.id, auth, capability, undefined, after);
    await expect(read(foreign.id)).rejects.toThrow('unavailable');
    await expect(read(f.customer.id, f.auth.id, 'A'.repeat(43))).rejects.toThrow('unavailable');
    await expect(read(f.customer.id, randomUUID())).rejects.toThrow();
    await expect(read(f.customer.id, f.auth.id, started.capabilityToken, 'bad cursor!'))
      .rejects.toThrow('cursor');
    await db.getRepository(Access).save({ organizationId: f.customer.id, status: 'suspended', version: 1 });
    await expect(read()).rejects.toThrow('state changed');
    await db.getRepository(Access).update({ organizationId: f.customer.id }, { status: 'active', version: 0 });
    await db.getRepository(Support).update({ id: started.id }, { expiresAt: new Date(Date.now() - 1000) });
    await expect(read()).rejects.toThrow('expired');
    expect(await db.getRepository(Log).countBy({ entityId: started.id,
      action: 'support_session.read_activity' })).toBe(0);
  });

  it('does not disclose activity when its durable read audit cannot be committed', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_activity_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.read_activity' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic activity audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_activity_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_activity_audit()`);
    try {
      await expect(f.service.readActivity(started.id, f.customer.id, f.actor.id,
        f.auth.id, started.capabilityToken)).rejects.toThrow('synthetic activity audit failure');
      expect(await db.getRepository(Log).countBy({ entityId: started.id,
        action: 'support_session.read_activity' })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_support_activity_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_activity_audit()`);
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const startAudit = await fresh.getRepository(Log).findOneByOrFail({ entityId: started.id,
        action: 'support_session.start' });
      expect(startAudit.organizationId).toBe(f.customer.id);
    } finally { await fresh.destroy(); }
  });

  it('assigns an initial driver through dispatch and atomically audits route, job and fleet changes', async () => {
    const f = await fixture(true);
    const a = await assignmentFixture(f);
    const result = await f.service.assignInitialRouteDriver(a.started.id, f.customer.id, a.route.id,
      f.actor.id, f.auth.id, a.started.capabilityToken, a.dto, 'support-assign-driver');
    expect(result.route).toMatchObject({ id: a.route.id, driverId: a.driver.id,
      vehicleId: a.vehicle.id, status: 'assigned' });
    expect(result.route).not.toHaveProperty('routeData');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: a.route.id }))
        .toMatchObject({ organizationId: f.customer.id, driverId: a.driver.id, status: 'assigned' });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: a.job.id }))
        .toMatchObject({ assignedRouteId: a.route.id, status: 'assigned' });
      expect(await fresh.getRepository(Driver).findOneByOrFail({ id: a.driver.id }))
        .toMatchObject({ currentVehicleId: a.vehicle.id, status: 'on_route' });
      expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: a.vehicle.id }))
        .toMatchObject({ status: 'in_route' });
      expect(await fresh.getRepository(Version).countBy({ routeId: a.route.id })).toBeGreaterThan(0);
      expect(await fresh.getRepository(Event).countBy({ routeId: a.route.id,
        eventType: 'ROUTE_DRIVER_ASSIGNED' })).toBe(1);
      const audit = await fresh.getRepository(Log).findOneByOrFail({ entityId: a.route.id,
        action: 'support_route.assign_initial_driver' });
      expect(audit).toMatchObject({
          organizationId: f.customer.id, actorId: f.actor.id, actorType: 'trovan_operator',
          previousValue: { driverId: null, vehicleId: a.vehicle.id, status: 'planned',
            effects: {
              driver: { id: a.driver.id, status: 'off_duty', currentVehicleId: null },
              vehicle: { id: a.vehicle.id, status: 'available' },
              jobs: [{ id: a.job.id, status: 'pending', assignedRouteId: null }],
              latestRouteVersion: null,
            } },
          newValue: { driverId: a.driver.id, vehicleId: a.vehicle.id,
            supportSessionId: a.started.id, requestId: 'support-assign-driver',
            effects: {
              driver: { id: a.driver.id, status: 'on_route', currentVehicleId: a.vehicle.id },
              vehicle: { id: a.vehicle.id, status: 'in_route' },
              jobs: [{ id: a.job.id, status: 'assigned', assignedRouteId: a.route.id }],
              latestRouteVersion: { status: 'DRAFT' },
              createdRouteVersions: [{ status: 'PUBLISHED' }, { status: 'DRAFT' }],
            } },
        });
      expect(audit.newValue.effects.latestRouteVersion.id).toBeTruthy();
      expect(audit.newValue.effects.createdRouteVersions[1].id)
        .toBe(audit.newValue.effects.latestRouteVersion.id);
      expect(JSON.stringify(audit)).not.toContain(a.driver.email);
      expect(JSON.stringify(audit)).not.toContain(a.driver.licenseNumber);
      expect(JSON.stringify(audit)).not.toContain(a.vehicle.licensePlate);
      const readback = await f.service.readRouteDetail(a.started.id, f.customer.id, a.route.id,
        f.actor.id, f.auth.id, a.started.capabilityToken);
      expect(readback.route.driverId).toBe(a.driver.id);
      expect(readback.route.updatedAt.toISOString()).toBe(result.route.updatedAt);
    } finally { await fresh.destroy(); }
  });

  it('denies disabled, cross-tenant, stale, degraded and no-longer-undispatched driver assignments', async () => {
    const f = await fixture(true);
    const a = await assignmentFixture(f);
    const foreign = await fixture(true);
    const foreignDriver = await db.getRepository(Driver).save({ organizationId: foreign.customer.id,
      firstName: 'Foreign', lastName: 'Driver', email: `${randomUUID()}@example.test`, phone: '555-0102',
      licenseNumber: `TEST-${randomUUID()}`, licenseExpiryDate: new Date('2031-01-01') });
    const write = (dto: typeof a.dto, token = a.started.capabilityToken) =>
      f.service.assignInitialRouteDriver(a.started.id, f.customer.id, a.route.id,
        f.actor.id, f.auth.id, token, dto);
    await expect(write({ ...a.dto, driverId: foreignDriver.id })).rejects.toThrow('not found');
    await expect(write({ ...a.dto, expectedUpdatedAt: new Date(0).toISOString() })).rejects.toThrow('refresh');
    await db.getRepository(Driver).update({ id: a.driver.id }, { employmentStatus: 'suspended' });
    await expect(write(a.dto)).rejects.toThrow('no longer available');
    await db.getRepository(Driver).update({ id: a.driver.id }, { employmentStatus: 'active' });
    await expect(write(a.dto, 'a'.repeat(43))).rejects.toThrow('unavailable');
    await expect(f.service.assignInitialRouteDriver(a.started.id, foreign.customer.id, a.route.id,
      f.actor.id, f.auth.id, a.started.capabilityToken, a.dto)).rejects.toThrow();
    await db.getRepository(Route).update({ id: a.route.id }, { routeData: { is_fallback: true } });
    const degraded = await db.getRepository(Route).findOneByOrFail({ id: a.route.id });
    await expect(write({ ...a.dto, expectedUpdatedAt: degraded.updatedAt.toISOString() }))
      .rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
    await db.getRepository(Route).update({ id: a.route.id }, { routeData: verifiedRouteData });
    await db.getRepository(Job).update({ id: a.job.id }, { status: 'completed' });
    const withCompletedJob = await db.getRepository(Route).findOneByOrFail({ id: a.route.id });
    await expect(write({ ...a.dto, expectedUpdatedAt: withCompletedJob.updatedAt.toISOString() }))
      .rejects.toThrow('no longer assignable');
    await db.getRepository(Job).update({ id: a.job.id }, { status: 'pending' });
    await db.getRepository(Route).update({ id: a.route.id }, { routeData: verifiedRouteData,
      dispatchedAt: new Date() });
    const dispatched = await db.getRepository(Route).findOneByOrFail({ id: a.route.id });
    await expect(write({ ...a.dto, expectedUpdatedAt: dispatched.updatedAt.toISOString() }))
      .rejects.toThrow('undispatched');
    const disabled = await fixture();
    const d = await assignmentFixture(disabled);
    await expect(disabled.service.assignInitialRouteDriver(d.started.id, disabled.customer.id,
      d.route.id, disabled.actor.id, disabled.auth.id, d.started.capabilityToken, d.dto))
      .rejects.toThrow('disabled');
    await db.getRepository(Support).update({ id: a.started.id }, { expiresAt: new Date(Date.now() - 1000) });
    await expect(write({ ...a.dto, expectedUpdatedAt: dispatched.updatedAt.toISOString() }))
      .rejects.toThrow('expired');
    expect(await db.getRepository(Log).countBy({ entityId: a.route.id,
      action: 'support_route.assign_initial_driver' })).toBe(0);
  });

  it('rolls back the dispatch event, route, job and fleet state when the staff audit fails', async () => {
    const f = await fixture(true);
    const a = await assignmentFixture(f);
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_route_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_route.assign_initial_driver' AND NEW.entity_id = '${a.route.id}' THEN
        RAISE EXCEPTION 'synthetic support route audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_route_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_route_audit()`);
    try {
      await expect(f.service.assignInitialRouteDriver(a.started.id, f.customer.id, a.route.id,
        f.actor.id, f.auth.id, a.started.capabilityToken, a.dto))
        .rejects.toThrow('synthetic support route audit failure');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: a.route.id }))
          .toMatchObject({ driverId: null, status: 'planned' });
        expect(await fresh.getRepository(Job).findOneByOrFail({ id: a.job.id }))
          .toMatchObject({ assignedRouteId: null, status: 'pending' });
        expect(await fresh.getRepository(Driver).findOneByOrFail({ id: a.driver.id }))
          .toMatchObject({ currentVehicleId: null, status: 'off_duty' });
        expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: a.vehicle.id }))
          .toMatchObject({ status: 'available' });
        expect(await fresh.getRepository(Version).countBy({ routeId: a.route.id })).toBe(0);
        expect(await fresh.getRepository(Event).countBy({ routeId: a.route.id })).toBe(0);
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`DROP TRIGGER reject_support_route_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_route_audit()`);
    }
  });

  it('issues a one-time scoped capability and audits a customer-profile read', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id), 'support-start-read');
    expect(started.capabilityToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await f.service.get(started.id, f.actor.id, f.auth.id)).capabilityToken).toBeUndefined();
    const profile = await f.service.readOrganizationProfile(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-profile-read');
    expect(profile.organization).toMatchObject({ id: f.customer.id, serviceTimezone: 'America/Denver' });
    expect(profile.organization).not.toHaveProperty('settings');
    expect(profile.supportSession).toMatchObject({ id: started.id });
    expect(await db.getRepository(Log).findOneByOrFail({ entityId: started.id,
      action: 'support_session.read_organization_profile' }))
      .toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
        newValue: { requestId: 'support-profile-read' } });
    await expect(f.service.readOrganizationProfile(started.id, f.customer.id,
      f.actor.id, f.auth.id, 'wrong-token')).rejects.toThrow();
    await expect(f.service.readOrganizationProfile(started.id, f.operator.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow();
    await expect(f.service.readOrganizationProfile(started.id, f.customer.id,
      f.actor.id, randomUUID(), started.capabilityToken)).rejects.toThrow();
  });

  it('returns only paginated target driver and vehicle rosters with durable read audits', async () => {
    const f = await fixture();
    const other = await fixture();
    const driverInput = (organizationId: string, index: number) => ({
      organizationId, firstName: `Driver${index}`, lastName: 'Synthetic',
      email: `${randomUUID()}@example.test`, phone: '555-PRIVATE',
      licenseNumber: `PRIVATE-${randomUUID()}`, licenseExpiryDate: new Date('2031-01-01'),
      currentLocation: { lat: 38.1, lng: -90.1 },
    });
    const vehicleInput = (organizationId: string, index: number) => ({
      organizationId, make: 'Synthetic', model: `Van${index}`, year: 2026,
      licensePlate: `PRIVATE-${randomUUID().slice(0, 8)}`,
      vin: 'PRIVATEVIN1234567', currentLocation: { lat: 38.2, lng: -90.2 },
    });
    const ownDrivers = await db.getRepository(Driver).save(Array.from({ length: 51 }, (_, i) => driverInput(f.customer.id, i)));
    const ownVehicles = await db.getRepository(Vehicle).save(Array.from({ length: 51 }, (_, i) => vehicleInput(f.customer.id, i)));
    const foreignDriver = await db.getRepository(Driver).save(driverInput(other.customer.id, 99));
    const foreignVehicle = await db.getRepository(Vehicle).save(vehicleInput(other.customer.id, 99));
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    for (const [kind, method, own, foreign] of [
      ['drivers', 'readRecentDrivers', ownDrivers, foreignDriver],
      ['vehicles', 'readRecentVehicles', ownVehicles, foreignVehicle],
    ] as const) {
      const first = await f.service[method](started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken, `support-${kind}-first`);
      expect(first[kind]).toHaveLength(50);
      expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      const second = await f.service[method](started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken, `support-${kind}-second`, first.nextCursor);
      expect(second[kind]).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      const returned = [...first[kind], ...second[kind]];
      expect(new Set(returned.map((row: { id: string }) => row.id))).toEqual(new Set(own.map((row: { id: string }) => row.id)));
      expect(returned.map((row: { id: string }) => row.id)).not.toContain(foreign.id);
      for (const record of returned) {
        expect(record).not.toHaveProperty('email');
        expect(record).not.toHaveProperty('phone');
        expect(record).not.toHaveProperty('licenseNumber');
        expect(record).not.toHaveProperty('licensePlate');
        expect(record).not.toHaveProperty('vin');
        expect(record).not.toHaveProperty('currentLocation');
      }
      await expect(f.service[method](started.id, other.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      for (const [kind, action] of [
        ['drivers', 'support_session.read_recent_drivers'],
        ['vehicles', 'support_session.read_recent_vehicles'],
      ] as const) {
        const audits = await fresh.getRepository(Log).findBy({ entityId: started.id, action });
        expect(audits).toHaveLength(2);
        expect(audits.map((audit: any) => audit.newValue.requestId).sort()).toEqual([
          `support-${kind}-first`, `support-${kind}-second`]);
      }
    } finally { await fresh.destroy(); }
    await db.getRepository(Access).save({ organizationId: f.customer.id, status: 'suspended', version: 1 });
    await expect(f.service.readRecentDrivers(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Customer service state changed');
    await expect(f.service.readRecentVehicles(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Customer service state changed');
  });

  it('does not release driver roster data when its audit cannot commit', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_driver_roster_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.read_recent_drivers' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic driver roster audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_driver_roster_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_driver_roster_audit()`);
    try {
      await expect(f.service.readRecentDrivers(started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('synthetic driver roster audit failure');
    } finally {
      await db.query(`DROP TRIGGER reject_support_driver_roster_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_driver_roster_audit()`);
    }
  });

  it('returns only a bounded target-organization job summary and durably audits the read', async () => {
    const f = await fixture();
    const other = await fixture();
    const jobInput = (organizationId: string, customerName: string) => ({
      organizationId, customerName, pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z'),
      customerPhone: '555-0000', notes: 'Private customer note',
      routingRequirements: { accessCode: 'never-return-this-code' },
    });
    const own = await db.getRepository(Job).save(jobInput(f.customer.id, 'Target customer job'));
    await db.getRepository(Job).save(jobInput(other.customer.id, 'Foreign customer job'));
    const archived = await db.getRepository(Job).save({ ...jobInput(f.customer.id, 'Archived target job'),
      archivedAt: new Date() });
    const deleted = await db.getRepository(Job).save(jobInput(f.customer.id, 'Deleted target job'));
    await db.getRepository(Job).softDelete({ id: deleted.id });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const result = await f.service.readRecentJobs(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-jobs-read');
    expect(result.jobs).toEqual([expect.objectContaining({ id: own.id, customerName: 'Target customer job' })]);
    expect(result.jobs[0]).not.toHaveProperty('customerPhone');
    expect(result.jobs[0]).not.toHaveProperty('notes');
    expect(result.jobs[0]).not.toHaveProperty('routingRequirements');
    expect(result.jobs[0]).not.toHaveProperty('pickupAddress');
    expect(result.jobs[0]).not.toHaveProperty('deliveryAddress');
    expect(result.jobs.map((job: { id: string }) => job.id)).not.toContain(archived.id);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: started.id,
        action: 'support_session.read_recent_jobs' }))
        .toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
          newValue: { requestId: 'support-jobs-read', resultCount: 1 } });
    } finally { await fresh.destroy(); }
    await expect(f.service.readRecentJobs(started.id, other.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow();
  });

  it('caps support job reads and returns no jobs when their audit insert fails', async () => {
    const f = await fixture();
    const startTime = new Date('2026-09-23T12:00:00Z');
    const endTime = new Date('2026-09-23T14:00:00Z');
    await db.getRepository(Job).save(Array.from({ length: 51 }, (_, index) => ({
      organizationId: f.customer.id, customerName: `Synthetic job ${index}`,
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      timeWindowStart: startTime, timeWindowEnd: endTime,
    })));
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const result = await f.service.readRecentJobs(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken);
    expect(result.jobs).toHaveLength(50);
    expect(result.limit).toBe(50);
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_jobs_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.read_recent_jobs' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic support jobs audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_jobs_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_jobs_audit()`);
    try {
      await expect(f.service.readRecentJobs(started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken))
        .rejects.toThrow('synthetic support jobs audit failure');
      expect(await db.getRepository(Log).countBy({ entityId: started.id,
        action: 'support_session.read_recent_jobs' })).toBe(1);
    } finally {
      await db.query(`DROP TRIGGER reject_support_jobs_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_jobs_audit()`);
    }
  });

  it('pages every support list without crossing tenants, duplicates, or the audit boundary', async () => {
    const f = await fixture();
    const foreign = await fixture();
    const base = new Date('2026-10-01T12:00:00Z');
    const windowEnd = new Date('2026-10-01T14:00:00Z');
    await db.getRepository(Job).save(Array.from({ length: 51 }, (_, index) => ({
      organizationId: f.customer.id, customerName: `Page job ${index}`,
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      timeWindowStart: base, timeWindowEnd: windowEnd,
    })));
    await db.getRepository(Customer).save(Array.from({ length: 51 }, (_, index) => ({
      organizationId: f.customer.id, name: `Page customer ${index}`,
    })));
    await db.getRepository(Route).save(Array.from({ length: 51 }, () => ({
      organizationId: f.customer.id, jobIds: [], jobCount: 0,
    })));
    const foreignJob = await db.getRepository(Job).save({ organizationId: foreign.customer.id,
      customerName: 'Foreign page job', pickupAddress: 'Foreign pickup',
      deliveryAddress: 'Foreign delivery', timeWindowStart: base, timeWindowEnd: windowEnd });
    const foreignCustomer = await db.getRepository(Customer).save({
      organizationId: foreign.customer.id, name: 'Foreign page customer' });
    const foreignRoute = await db.getRepository(Route).save({
      organizationId: foreign.customer.id, jobIds: [], jobCount: 0 });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    for (const [kind, method, forbiddenId] of [
      ['jobs', 'readRecentJobs', foreignJob.id],
      ['customers', 'readRecentCustomers', foreignCustomer.id],
      ['routes', 'readRecentRoutes', foreignRoute.id],
    ] as const) {
      const first = await f.service[method](started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken, `support-${kind}-page-1`);
      expect(first[kind]).toHaveLength(50);
      expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      const second = await f.service[method](started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken, `support-${kind}-page-2`, first.nextCursor);
      expect(second[kind]).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      const ids = [...first[kind], ...second[kind]].map((row: { id: string }) => row.id);
      expect(new Set(ids).size).toBe(51);
      expect(ids).not.toContain(forbiddenId);
      await expect(f.service[method](started.id, foreign.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken, undefined, first.nextCursor)).rejects.toThrow();
      await expect(f.service[method](started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken, undefined, 'not-a-cursor')).rejects.toThrow();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      for (const [kind, action] of [
        ['jobs', 'support_session.read_recent_jobs'],
        ['customers', 'support_session.read_recent_customers'],
        ['routes', 'support_session.read_recent_routes'],
      ] as const) {
        const audits = await fresh.getRepository(Log).findBy({ entityId: started.id, action });
        expect(audits).toHaveLength(2);
        expect(audits.map((audit: any) => audit.newValue.requestId).sort()).toEqual([
          `support-${kind}-page-1`, `support-${kind}-page-2`]);
      }
    } finally { await fresh.destroy(); }
  });

  it('returns only audited, bounded target route summaries and denies mismatched or suspended access', async () => {
    const f = await fixture();
    const other = await fixture();
    const own = await db.getRepository(Route).save({ organizationId: f.customer.id,
      jobIds: [randomUUID()], jobCount: 1, notes: 'Private routing note',
      routeData: { accessCode: 'do-not-return' }, dispatchNote: 'Private dispatch note' });
    await db.getRepository(Route).save({ organizationId: other.customer.id,
      jobIds: [randomUUID()], jobCount: 1, notes: 'Foreign route' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const result = await f.service.readRecentRoutes(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-routes-read');
    expect(result.routes).toEqual([expect.objectContaining({ id: own.id, jobCount: 1 })]);
    for (const secret of ['routeData', 'jobIds', 'notes', 'dispatchNote', 'polyline']) {
      expect(result.routes[0]).not.toHaveProperty(secret);
    }
    expect(result.limit).toBe(50);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: started.id,
        action: 'support_session.read_recent_routes' }))
        .toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
          newValue: { targetOrganizationId: f.customer.id, requestId: 'support-routes-read', resultCount: 1 } });
    } finally { await fresh.destroy(); }
    await expect(f.service.readRecentRoutes(started.id, other.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow();
    await expect(f.service.readRecentRoutes(started.id, f.customer.id,
      other.actor.id, other.auth.id, started.capabilityToken)).rejects.toThrow();
    await db.getRepository(Access).save({ organizationId: f.customer.id,
      status: 'suspended', version: 1 });
    await expect(f.service.readRecentRoutes(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Customer service state changed');
  });

  it('pages only unresolved target exceptions, suppresses free text, and durably audits each read', async () => {
    const f = await fixture();
    const other = await fixture();
    const own = await db.getRepository(DispatchException).save(Array.from({ length: 51 }, (_, index) => ({
      organizationId: f.customer.id, code: index === 0 ? 'STOP_FAILED' : 'PRIVATE-ACCESS-CODE',
      message: 'PRIVATE ACCESS INSTRUCTIONS', details: { accessCode: 'PRIVATE-CODE' },
      status: index === 1 ? 'ACKNOWLEDGED' : 'OPEN',
    })));
    const foreign = await db.getRepository(DispatchException).save({ organizationId: other.customer.id,
      code: 'STOP_FAILED', message: 'Foreign exception', status: 'OPEN' });
    const resolved = await db.getRepository(DispatchException).save({ organizationId: f.customer.id,
      code: 'STOP_FAILED', message: 'Already resolved', status: 'RESOLVED' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const first = await f.service.readUnresolvedExceptions(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-exceptions-first');
    expect(first.exceptions).toHaveLength(50);
    expect(first.limit).toBe(50);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const second = await f.service.readUnresolvedExceptions(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-exceptions-second', first.nextCursor);
    expect(second.exceptions).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const visible = [...first.exceptions, ...second.exceptions];
    expect(new Set(visible.map((item: any) => item.id))).toEqual(new Set(own.map((item: any) => item.id)));
    expect(visible.map((item: any) => item.id)).not.toContain(foreign.id);
    expect(visible.map((item: any) => item.id)).not.toContain(resolved.id);
    expect(visible.find((item: any) => item.id === own[0].id)?.code).toBe('STOP_FAILED');
    expect(visible.filter((item: any) => item.code === 'OTHER')).toHaveLength(50);
    for (const item of visible) {
      expect(Object.keys(item).sort()).toEqual(['code', 'createdAt', 'id', 'revision', 'routeId', 'status', 'updatedAt']);
      expect(JSON.stringify(item)).not.toMatch(/PRIVATE|accessCode|Foreign/);
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const audits = await fresh.getRepository(Log).findBy({ entityId: started.id,
        action: 'support_session.read_unresolved_exceptions' });
      expect(audits).toHaveLength(2);
      expect(audits.map((audit: any) => audit.newValue.requestId).sort())
        .toEqual(['support-exceptions-first', 'support-exceptions-second']);
    } finally { await fresh.destroy(); }
    await expect(f.service.readUnresolvedExceptions(started.id, other.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow();
    await expect(f.service.readUnresolvedExceptions(started.id, f.customer.id,
      other.actor.id, other.auth.id, started.capabilityToken)).rejects.toThrow();
    await expect(f.service.readUnresolvedExceptions(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken, undefined, 'not-a-cursor')).rejects.toThrow();
    await db.getRepository(Access).save({ organizationId: f.customer.id, status: 'suspended', version: 1 });
    await expect(f.service.readUnresolvedExceptions(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Customer service state changed');
  });

  it('returns no exception data if its audit fails or the support capability expires', async () => {
    const f = await fixture();
    await db.getRepository(DispatchException).save({ organizationId: f.customer.id,
      code: 'STOP_FAILED', message: 'Sensitive exception note', status: 'OPEN' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_exception_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.read_unresolved_exceptions' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic support exception audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_exception_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_exception_audit()`);
    try {
      await expect(f.service.readUnresolvedExceptions(started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken))
        .rejects.toThrow('synthetic support exception audit failure');
    } finally {
      await db.query(`DROP TRIGGER reject_support_exception_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_exception_audit()`);
    }
    await db.getRepository(Support).update({ id: started.id }, { expiresAt: new Date(Date.now() - 1000) });
    await expect(f.service.readUnresolvedExceptions(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Support capability has expired');
    expect(await db.getRepository(Log).countBy({ entityId: started.id,
      action: 'support_session.read_unresolved_exceptions' })).toBe(0);
  });

  it('acknowledges only an open target exception and atomically stages its event and sanitized audit', async () => {
    const f = await fixture(true);
    const other = await fixture(true);
    const route = await db.getRepository(Route).save({ organizationId: f.customer.id, jobIds: [], jobCount: 0 });
    const own = await db.getRepository(DispatchException).save({ organizationId: f.customer.id,
      routeId: route.id, code: 'STOP_FAILED', message: 'PRIVATE DELIVERY INSTRUCTIONS',
      details: { accessCode: 'PRIVATE-CODE' }, status: 'OPEN' });
    const foreign = await db.getRepository(DispatchException).save({ organizationId: other.customer.id,
      routeId: route.id, code: 'STOP_FAILED', message: 'Foreign exception', status: 'OPEN' });
    const endpoint = await db.getRepository(Endpoint).save({ organizationId: f.customer.id,
      name: 'Synthetic support event receiver', url: 'https://support-events.example.test/hook',
      signingSecret: 'synthetic-only-signing-secret', subscribedEvents: ['exception.acknowledged'], status: 'ACTIVE' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    expect(own.revision).toBe(1);
    await expect(f.service.acknowledgeException(started.id, f.customer.id, foreign.id,
      f.actor.id, f.auth.id, started.capabilityToken, { expectedRevision: foreign.revision }))
      .rejects.toThrow();
    await expect(f.service.acknowledgeException(started.id, other.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, { expectedRevision: own.revision }))
      .rejects.toThrow();
    await expect(f.service.acknowledgeException(started.id, f.customer.id, own.id,
      other.actor.id, other.auth.id, started.capabilityToken, { expectedRevision: own.revision }))
      .rejects.toThrow();
    await expect(f.service.acknowledgeException(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, 'invalid-capability', { expectedRevision: own.revision }))
      .rejects.toThrow();
    await expect(f.service.acknowledgeException(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, { expectedRevision: own.revision + 1 }))
      .rejects.toThrow('Exception changed');

    const changed = await f.service.acknowledgeException(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, { expectedRevision: own.revision }, 'support-ack-1');
    expect(changed.exception).toMatchObject({ id: own.id, routeId: route.id,
      code: 'STOP_FAILED', status: 'ACKNOWLEDGED', revision: own.revision + 1 });
    expect(Object.keys(changed.exception).sort()).toEqual(['code', 'createdAt', 'id', 'revision',
      'routeId', 'status', 'updatedAt']);
    expect(JSON.stringify(changed)).not.toMatch(/PRIVATE|accessCode|Foreign/);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: own.id }))
        .toMatchObject({ status: 'ACKNOWLEDGED', acknowledgedByUserId: f.actor.id,
          revision: own.revision + 1 });
      const audit = await fresh.getRepository(Log).findOneByOrFail({ entityId: own.id,
        action: 'support_exception.acknowledge' });
      expect(audit).toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
        previousValue: { status: 'OPEN', revision: own.revision },
        newValue: { status: 'ACKNOWLEDGED', revision: own.revision + 1,
          supportSessionId: started.id, targetOrganizationId: f.customer.id, requestId: 'support-ack-1' } });
      expect(JSON.stringify(audit)).not.toMatch(/PRIVATE|accessCode/);
      expect(await fresh.getRepository(Delivery).findOneByOrFail({ endpointId: endpoint.id,
        eventType: 'exception.acknowledged' })).toMatchObject({ organizationId: f.customer.id, status: 'PENDING' });
    } finally { await fresh.destroy(); }
    await expect(f.service.acknowledgeException(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, { expectedRevision: own.revision }))
      .rejects.toThrow('Exception changed');
  });

  it('rolls back support exception acknowledgement and webhook staging when the audit fails', async () => {
    const f = await fixture(true);
    const route = await db.getRepository(Route).save({ organizationId: f.customer.id, jobIds: [], jobCount: 0 });
    const own = await db.getRepository(DispatchException).save({ organizationId: f.customer.id,
      routeId: route.id, code: 'STOP_FAILED', message: 'PRIVATE NOTE', status: 'OPEN' });
    const endpoint = await db.getRepository(Endpoint).save({ organizationId: f.customer.id,
      name: 'Synthetic rollback receiver', url: 'https://support-events.example.test/rollback',
      signingSecret: 'synthetic-only-signing-secret', subscribedEvents: ['exception.acknowledged'], status: 'ACTIVE' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_ack_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_exception.acknowledge' AND NEW.entity_id = '${own.id}' THEN
        RAISE EXCEPTION 'synthetic support acknowledgement audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_ack_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_ack_audit()`);
    try {
      await expect(f.service.acknowledgeException(started.id, f.customer.id, own.id,
        f.actor.id, f.auth.id, started.capabilityToken, { expectedRevision: own.revision }))
        .rejects.toThrow('synthetic support acknowledgement audit failure');
    } finally {
      await db.query(`DROP TRIGGER reject_support_ack_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_ack_audit()`);
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: own.id }))
        .toMatchObject({ status: 'OPEN', acknowledgedByUserId: null, revision: own.revision });
      expect(await fresh.getRepository(Delivery).countBy({ endpointId: endpoint.id,
        eventType: 'exception.acknowledged' })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('reads a single owned route with only owned operational jobs and commits an audit before returning', async () => {
    const f = await fixture();
    const other = await fixture();
    const ownJob = await db.getRepository(Job).save({ organizationId: f.customer.id,
      customerName: 'Target delivery', pickupAddress: 'Depot address', deliveryAddress: 'Delivery address',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'), timeWindowEnd: new Date('2026-09-23T14:00:00Z'),
      customerPhone: '555-0000', notes: 'Private note', routingRequirements: { accessCode: 'secret' } });
    const foreignJob = await db.getRepository(Job).save({ organizationId: other.customer.id,
      customerName: 'Foreign delivery', pickupAddress: 'Foreign depot', deliveryAddress: 'Foreign delivery',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'), timeWindowEnd: new Date('2026-09-23T14:00:00Z') });
    const ownRoute = await db.getRepository(Route).save({ organizationId: f.customer.id,
      jobIds: [ownJob.id, foreignJob.id], jobCount: 2, notes: 'Private route note',
      routeData: { accessCode: 'route-secret' } });
    const foreignRoute = await db.getRepository(Route).save({ organizationId: other.customer.id,
      jobIds: [foreignJob.id], jobCount: 1 });
    const ownStop = await db.getRepository(RunStop).save({ organizationId: f.customer.id,
      routeId: ownRoute.id, jobId: ownJob.id, jobStopId: randomUUID(), stopSequence: 1,
      status: 'FAILED', proofRequired: true, notes: 'Private driver note',
      plannedArrival: new Date('2026-09-23T12:30:00Z'), actualArrival: new Date('2026-09-23T12:36:00Z') });
    await db.getRepository(RunStop).save({ organizationId: other.customer.id,
      routeId: ownRoute.id, jobId: foreignJob.id, jobStopId: randomUUID(), stopSequence: 2,
      status: 'SERVICED', notes: 'Foreign driver note' });
    await db.getRepository(RunStop).save({ organizationId: f.customer.id,
      routeId: ownRoute.id, jobId: foreignJob.id, jobStopId: randomUUID(), stopSequence: 3,
      status: 'SERVICED', notes: 'Wrong-job driver note' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const result = await f.service.readRouteDetail(started.id, f.customer.id, ownRoute.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-route-detail');
    expect(result.route).toMatchObject({ id: ownRoute.id, jobCount: 2 });
    expect(result.jobs).toEqual([expect.objectContaining({ id: ownJob.id,
      customerName: 'Target delivery', deliveryAddress: 'Delivery address' })]);
    expect(result.jobs[0]).not.toHaveProperty('customerPhone');
    expect(result.jobs[0]).not.toHaveProperty('notes');
    expect(result.jobs[0]).not.toHaveProperty('routingRequirements');
    expect(result.route).not.toHaveProperty('routeData');
    expect(result.route).not.toHaveProperty('jobIds');
    expect(result.stops).toEqual([{ sequence: 1, jobId: ownJob.id, status: 'FAILED',
      plannedArrival: ownStop.plannedArrival, actualArrival: ownStop.actualArrival,
      actualDeparture: null, proofRequired: true }]);
    expect(result.stopsTruncated).toBe(false);
    expect(JSON.stringify(result)).not.toContain('Private driver note');
    expect(JSON.stringify(result)).not.toContain('Foreign driver note');
    expect(JSON.stringify(result)).not.toContain('Wrong-job driver note');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: started.id,
        action: 'support_session.read_route_detail' }))
        .toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
          newValue: { targetOrganizationId: f.customer.id, routeId: ownRoute.id,
            resultCount: 1, stopResultCount: 1, stopsTruncated: false,
            requestId: 'support-route-detail' } });
    } finally { await fresh.destroy(); }
    await expect(f.service.readRouteDetail(started.id, f.customer.id, foreignRoute.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Route not found');
    await expect(f.service.readRouteDetail(started.id, other.customer.id, ownRoute.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow();
    await expect(f.service.readRouteDetail(started.id, f.customer.id, ownRoute.id,
      f.actor.id, randomUUID(), started.capabilityToken)).rejects.toThrow();
    await db.getRepository(Access).save({ organizationId: f.customer.id, status: 'suspended', version: 1 });
    await expect(f.service.readRouteDetail(started.id, f.customer.id, ownRoute.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Customer service state changed');
  });

  it('does not return route detail when its read audit fails or the session expires', async () => {
    const f = await fixture();
    const job = await db.getRepository(Job).save({ organizationId: f.customer.id,
      customerName: 'Audit failure job', pickupAddress: 'Synthetic depot',
      deliveryAddress: 'Synthetic customer',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z') });
    const route = await db.getRepository(Route).save({ organizationId: f.customer.id,
      jobIds: [job.id], jobCount: 1 });
    await db.getRepository(RunStop).save({ organizationId: f.customer.id,
      routeId: route.id, jobId: job.id, jobStopId: randomUUID(), stopSequence: 1,
      status: 'ARRIVED', notes: 'Private stop status note' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_route_detail_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.read_route_detail' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic support route detail audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_route_detail_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_route_detail_audit()`);
    try {
      await expect(f.service.readRouteDetail(started.id, f.customer.id, route.id,
        f.actor.id, f.auth.id, started.capabilityToken))
        .rejects.toThrow('synthetic support route detail audit failure');
      expect(await db.getRepository(Log).countBy({ entityId: started.id,
        action: 'support_session.read_route_detail' })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_support_route_detail_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_route_detail_audit()`);
    }
    await db.getRepository(Support).update({ id: started.id }, { expiresAt: new Date(Date.now() - 1000) });
    await expect(f.service.readRouteDetail(started.id, f.customer.id, route.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Support capability has expired');
  });

  it('caps support stop status at 200 records and rejects unknown recorded outcomes', async () => {
    const f = await fixture();
    const job = await db.getRepository(Job).save({ organizationId: f.customer.id,
      customerName: 'Large route job', pickupAddress: 'Synthetic depot',
      deliveryAddress: 'Synthetic customer',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z') });
    const route = await db.getRepository(Route).save({ organizationId: f.customer.id,
      jobIds: [job.id], jobCount: 1 });
    await db.getRepository(RunStop).save(Array.from({ length: 201 }, (_, index) => ({
      organizationId: f.customer.id, routeId: route.id, jobId: job.id,
      jobStopId: randomUUID(), stopSequence: index + 1, status: 'PENDING',
    })));
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const result = await f.service.readRouteDetail(started.id, f.customer.id, route.id,
      f.actor.id, f.auth.id, started.capabilityToken);
    expect(result.stops).toHaveLength(200);
    expect(result.stopLimit).toBe(200);
    expect(result.stopsTruncated).toBe(true);
    expect(result.stops.at(-1).sequence).toBe(200);
    await db.getRepository(RunStop).update({ routeId: route.id, stopSequence: 1 },
      { status: 'UNREVIEWED' });
    await expect(f.service.readRouteDetail(started.id, f.customer.id, route.id,
      f.actor.id, f.auth.id, started.capabilityToken))
      .rejects.toThrow('requires operator review');
    expect(await db.getRepository(Log).countBy({ entityId: started.id,
      action: 'support_session.read_route_detail' })).toBe(1);
  });

  it('caps route review and rolls back the read response if its audit cannot commit', async () => {
    const f = await fixture();
    await db.getRepository(Route).save(Array.from({ length: 51 }, () => ({
      organizationId: f.customer.id, jobIds: [], jobCount: 0,
    })));
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const listed = await f.service.readRecentRoutes(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken);
    expect(listed.routes).toHaveLength(50);
    expect(listed.limit).toBe(50);
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_routes_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.read_recent_routes' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic support routes audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_routes_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_routes_audit()`);
    try {
      await expect(f.service.readRecentRoutes(started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken))
        .rejects.toThrow('synthetic support routes audit failure');
    } finally {
      await db.query(`DROP TRIGGER reject_support_routes_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_routes_audit()`);
    }
  });

  it.each(['expired', 'revoked'])('denies route review after the support session is %s', async (state) => {
    const f = await fixture();
    const route = await db.getRepository(Route).save({ organizationId: f.customer.id, jobIds: [], jobCount: 0 });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.getRepository(Support).update({ id: started.id }, state === 'expired'
      ? { expiresAt: new Date(Date.now() - 1000) }
      : { revokedAt: new Date() });
    await expect(f.service.readRecentRoutes(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Support capability has expired');
    await expect(f.service.readRouteDetail(started.id, f.customer.id, route.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('Support capability has expired');
    expect(await db.getRepository(Log).countBy({ entityId: started.id,
      action: 'support_session.read_recent_routes' })).toBe(0);
  });

  it('lists only target customers and commits a name correction with full staff attribution', async () => {
    const f = await fixture(true);
    const other = await fixture();
    const own = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Original customer', email: 'private@example.test', notes: 'Private customer note' });
    const foreign = await db.getRepository(Customer).save({ organizationId: other.customer.id,
      name: 'Foreign customer' });
    const deleted = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Deleted customer' });
    await db.getRepository(Customer).softDelete({ id: deleted.id });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const listing = await f.service.readRecentCustomers(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-customers-read');
    expect(listing.customers).toEqual([expect.objectContaining({ id: own.id, name: 'Original customer' })]);
    expect(listing.customers[0]).not.toHaveProperty('email');
    expect(listing.customers[0]).not.toHaveProperty('notes');

    const corrected = await f.service.renameCustomer(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { expectedName: 'Original customer', name: ' Corrected customer ' }, 'support-customer-rename');
    expect(corrected.customer).toMatchObject({ id: own.id, name: 'Corrected customer' });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: own.id }))
        .toMatchObject({ organizationId: f.customer.id, name: 'Corrected customer',
          email: 'private@example.test', notes: 'Private customer note' });
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: foreign.id }))
        .toMatchObject({ name: 'Foreign customer' });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: own.id,
        action: 'support_customer.rename' })).toMatchObject({ organizationId: f.customer.id,
          actorId: f.actor.id, actorType: 'trovan_operator',
          previousValue: { name: 'Original customer' },
          newValue: { name: 'Corrected customer', supportSessionId: started.id,
            requestId: 'support-customer-rename' } });
    } finally { await fresh.destroy(); }
    await expect(f.service.renameCustomer(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { expectedName: 'Original customer', name: 'Stale correction' })).rejects.toThrow('refresh');
    await expect(f.service.renameCustomer(started.id, f.customer.id, foreign.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { expectedName: 'Foreign customer', name: 'Cross-tenant correction' })).rejects.toThrow('not found');
    expect(await db.getRepository(Log).countBy({ action: 'support_customer.rename', entityId: own.id })).toBe(1);
    await f.service.end(started.id, f.actor.id, f.auth.id);
    await expect(f.service.renameCustomer(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { expectedName: 'Corrected customer', name: 'After support end' })).rejects.toThrow('expired');
  });

  it('rolls back a customer correction if its audit row cannot be persisted', async () => {
    const f = await fixture(true);
    const customer = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Before failed audit' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_customer_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_customer.rename' AND NEW.entity_id = '${customer.id}' THEN
        RAISE EXCEPTION 'synthetic customer audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_customer_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_customer_audit()`);
    try {
      await expect(f.service.renameCustomer(started.id, f.customer.id, customer.id,
        f.actor.id, f.auth.id, started.capabilityToken,
        { expectedName: 'Before failed audit', name: 'Must roll back' }))
        .rejects.toThrow('synthetic customer audit failure');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Customer).findOneByOrFail({ id: customer.id }))
          .toMatchObject({ name: 'Before failed audit' });
        expect(await fresh.getRepository(Log).countBy({ action: 'support_customer.rename',
          entityId: customer.id })).toBe(0);
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`DROP TRIGGER reject_support_customer_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_customer_audit()`);
    }
  });

  it('denies a customer correction when concurrent suspension wins the organization lock', async () => {
    const f = await fixture(true);
    const customer = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Before suspension' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT id FROM "${schema}"."organizations" WHERE id = $1 FOR UPDATE`, [f.customer.id]);
      const write = f.service.renameCustomer(started.id, f.customer.id, customer.id,
        f.actor.id, f.auth.id, started.capabilityToken,
        { expectedName: 'Before suspension', name: 'Must not commit' });
      const settledWhileLocked = await Promise.race([
        write.then(() => true, () => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(settledWhileLocked).toBe(false);
      await runner.manager.getRepository(Access).save({ organizationId: f.customer.id,
        status: 'suspended', version: 1, reason: 'Synthetic concurrent support pause',
        changedByUserId: f.actor.id });
      await runner.commitTransaction();
      await expect(write).rejects.toThrow('state changed');
      expect(await db.getRepository(Customer).findOneByOrFail({ id: customer.id }))
        .toMatchObject({ name: 'Before suspension' });
      expect(await db.getRepository(Log).countBy({ action: 'support_customer.rename',
        entityId: customer.id })).toBe(0);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('keeps support writes off by default while read-only capability checks remain usable', async () => {
    const f = await fixture();
    const customer = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Unchanged while disabled' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    expect((await f.service.readRecentCustomers(started.id, f.customer.id,
      f.actor.id, f.auth.id, started.capabilityToken)).customers)
      .toEqual([expect.objectContaining({ id: customer.id })]);
    await expect(f.service.renameCustomer(started.id, f.customer.id, customer.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { expectedName: 'Unchanged while disabled', name: 'Must not write' }))
      .rejects.toThrow('disabled');
    expect(await db.getRepository(Customer).findOneByOrFail({ id: customer.id }))
      .toMatchObject({ name: 'Unchanged while disabled' });
    expect(await db.getRepository(Log).countBy({ action: 'support_customer.rename',
      entityId: customer.id })).toBe(0);
  });

  it('corrects only an unstarted target job label with revision and durable audit readback', async () => {
    const f = await fixture(true);
    const foreign = await fixture();
    const base = { pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z') };
    const own = await db.getRepository(Job).save({ ...base, organizationId: f.customer.id,
      customerName: 'Before correction', notes: 'Private job note' });
    const other = await db.getRepository(Job).save({ ...base, organizationId: foreign.customer.id,
      customerName: 'Foreign job' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const correction = { expectedRevision: own.revision, expectedCustomerName: 'Before correction',
      customerName: ' Corrected label ' };
    const result = await f.service.renameJobCustomer(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, correction, 'support-job-label');
    expect(result.job).toMatchObject({ id: own.id, customerName: 'Corrected label',
      revision: own.revision + 1 });
    expect(result.job).not.toHaveProperty('notes');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: own.id }))
        .toMatchObject({ organizationId: f.customer.id, customerName: 'Corrected label',
          revision: own.revision + 1, notes: 'Private job note' });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: other.id }))
        .toMatchObject({ customerName: 'Foreign job' });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: own.id,
        action: 'support_job.correct_customer_name' })).toMatchObject({
          organizationId: f.customer.id, actorId: f.actor.id, actorType: 'trovan_operator',
          previousValue: { customerName: 'Before correction', revision: own.revision },
          newValue: { customerName: 'Corrected label', revision: own.revision + 1,
            supportSessionId: started.id, requestId: 'support-job-label' },
        });
    } finally { await fresh.destroy(); }
    await expect(f.service.renameJobCustomer(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, correction)).rejects.toThrow('refresh');
    await expect(f.service.renameJobCustomer(started.id, f.customer.id, other.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { expectedRevision: other.revision, expectedCustomerName: 'Foreign job',
        customerName: 'Wrong tenant' })).rejects.toThrow('not found');
    expect(await db.getRepository(Log).countBy({ entityId: own.id,
      action: 'support_job.correct_customer_name' })).toBe(1);
  });

  it('rejects assigned, expired and disabled support job corrections', async () => {
    const f = await fixture(true);
    const base = { organizationId: f.customer.id, customerName: 'Never update',
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z') };
    const job = await db.getRepository(Job).save(base);
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const correction = { expectedRevision: job.revision,
      expectedCustomerName: 'Never update', customerName: 'Must not update' };
    await db.getRepository(Job).update({ id: job.id }, { assignedRouteId: randomUUID() });
    await expect(f.service.renameJobCustomer(started.id, f.customer.id, job.id,
      f.actor.id, f.auth.id, started.capabilityToken, correction)).rejects.toThrow('unstarted');
    await db.getRepository(Job).update({ id: job.id }, { assignedRouteId: null });
    const current = await db.getRepository(Job).findOneByOrFail({ id: job.id });
    await db.getRepository(Support).update({ id: started.id }, { expiresAt: new Date(Date.now() - 1000) });
    await expect(f.service.renameJobCustomer(started.id, f.customer.id, job.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { ...correction, expectedRevision: current.revision })).rejects.toThrow('expired');
    const disabled = await fixture();
    const disabledJob = await db.getRepository(Job).save({ ...base, organizationId: disabled.customer.id });
    const disabledSession = await disabled.service.start(disabled.actor.id, disabled.auth.id,
      input(disabled.customer.id));
    await expect(disabled.service.renameJobCustomer(disabledSession.id, disabled.customer.id,
      disabledJob.id, disabled.actor.id, disabled.auth.id, disabledSession.capabilityToken,
      { ...correction, expectedRevision: disabledJob.revision })).rejects.toThrow('disabled');
    expect(await db.getRepository(Job).findOneByOrFail({ id: job.id }))
      .toMatchObject({ customerName: 'Never update' });
  });

  it('rolls back a support job correction if its audit cannot commit', async () => {
    const f = await fixture(true);
    const job = await db.getRepository(Job).save({ organizationId: f.customer.id,
      customerName: 'Before failed audit', pickupAddress: 'Synthetic pickup',
      deliveryAddress: 'Synthetic delivery', timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z') });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_job_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_job.correct_customer_name' AND NEW.entity_id = '${job.id}' THEN
        RAISE EXCEPTION 'synthetic job audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_job_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_job_audit()`);
    try {
      await expect(f.service.renameJobCustomer(started.id, f.customer.id, job.id,
        f.actor.id, f.auth.id, started.capabilityToken,
        { expectedRevision: job.revision, expectedCustomerName: 'Before failed audit',
          customerName: 'Must roll back' })).rejects.toThrow('synthetic job audit failure');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Job).findOneByOrFail({ id: job.id }))
          .toMatchObject({ customerName: 'Before failed audit', revision: job.revision });
        expect(await fresh.getRepository(Log).countBy({ entityId: job.id,
          action: 'support_job.correct_customer_name' })).toBe(0);
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`DROP TRIGGER reject_support_job_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_job_audit()`);
    }
  });

  it('denies a support job correction when suspension wins the organization lock', async () => {
    const f = await fixture(true);
    const job = await db.getRepository(Job).save({ organizationId: f.customer.id,
      customerName: 'Before suspension', pickupAddress: 'Synthetic pickup',
      deliveryAddress: 'Synthetic delivery', timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z') });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT id FROM "${schema}"."organizations" WHERE id = $1 FOR UPDATE`,
        [f.customer.id]);
      const write = f.service.renameJobCustomer(started.id, f.customer.id, job.id,
        f.actor.id, f.auth.id, started.capabilityToken,
        { expectedRevision: job.revision, expectedCustomerName: 'Before suspension',
          customerName: 'Must not commit' });
      expect(await Promise.race([write.then(() => true, () => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))])).toBe(false);
      await runner.manager.getRepository(Access).save({ organizationId: f.customer.id,
        status: 'suspended', version: 1, reason: 'Synthetic support pause',
        changedByUserId: f.actor.id });
      await runner.commitTransaction();
      await expect(write).rejects.toThrow('state changed');
      expect(await db.getRepository(Job).findOneByOrFail({ id: job.id }))
        .toMatchObject({ customerName: 'Before suspension', revision: job.revision });
      expect(await db.getRepository(Log).countBy({ entityId: job.id,
        action: 'support_job.correct_customer_name' })).toBe(0);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('denies profile reads after revocation, expiry, service change, and WorkOS revocation', async () => {
    const revoked = await fixture();
    const revokedSupport = await revoked.service.start(revoked.actor.id, revoked.auth.id, input(revoked.customer.id));
    await revoked.service.end(revokedSupport.id, revoked.actor.id, revoked.auth.id);
    await expect(revoked.service.readOrganizationProfile(revokedSupport.id, revoked.customer.id,
      revoked.actor.id, revoked.auth.id, revokedSupport.capabilityToken)).rejects.toThrow('expired');

    const expired = await fixture();
    const expiredSupport = await expired.service.start(expired.actor.id, expired.auth.id, input(expired.customer.id));
    await db.getRepository(Support).update({ id: expiredSupport.id }, {
      createdAt: new Date(Date.now() - 30 * 60_000), expiresAt: new Date(Date.now() - 15 * 60_000),
    });
    await expect(expired.service.readOrganizationProfile(expiredSupport.id, expired.customer.id,
      expired.actor.id, expired.auth.id, expiredSupport.capabilityToken)).rejects.toThrow('expired');

    const changed = await fixture();
    const changedSupport = await changed.service.start(changed.actor.id, changed.auth.id, input(changed.customer.id));
    await db.getRepository(Access).save({ organizationId: changed.customer.id, status: 'active', version: 1,
      reason: 'Synthetic service state revision', changedByUserId: changed.actor.id });
    await expect(changed.service.readOrganizationProfile(changedSupport.id, changed.customer.id,
      changed.actor.id, changed.auth.id, changedSupport.capabilityToken)).rejects.toThrow('state changed');

    const providerRevoked = await fixture();
    const providerSupport = await providerRevoked.service.start(providerRevoked.actor.id,
      providerRevoked.auth.id, input(providerRevoked.customer.id));
    await db.getRepository(Revocation).save({ kind: 'session', subjectId: providerRevoked.auth.providerSessionId,
      eventId: `evt_${randomUUID()}`, occurredAt: new Date() });
    await expect(providerRevoked.service.readOrganizationProfile(providerSupport.id,
      providerRevoked.customer.id, providerRevoked.actor.id, providerRevoked.auth.id,
      providerSupport.capabilityToken)).rejects.toThrow('expired');
  });

  it('returns no profile data when the access-read audit cannot be persisted', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_read_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.read_organization_profile' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic support read audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_read_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_read_audit()`);
    try {
      await expect(f.service.readOrganizationProfile(started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken))
        .rejects.toThrow('synthetic support read audit failure');
    } finally {
      await db.query(`DROP TRIGGER reject_support_read_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_read_audit()`);
    }
  });

  it('cannot read customer data after a concurrent suspension wins the organization lock', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT id FROM "${schema}"."organizations" WHERE id = $1 FOR UPDATE`, [f.customer.id]);
      const read = f.service.readOrganizationProfile(started.id, f.customer.id,
        f.actor.id, f.auth.id, started.capabilityToken);
      const settledWhileLocked = await Promise.race([
        read.then(() => true, () => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(settledWhileLocked).toBe(false);
      await runner.manager.getRepository(Access).save({ organizationId: f.customer.id,
        status: 'suspended', version: 1, reason: 'Synthetic concurrent support pause',
        changedByUserId: f.actor.id });
      await runner.commitTransaction();
      await expect(read).rejects.toThrow('state changed');
      expect(await db.getRepository(Log).countBy({ entityId: started.id,
        action: 'support_session.read_organization_profile' })).toBe(0);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('persists a 15-minute record and start/end audits, readable from a fresh connection', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id), 'support-start-1');
    expect(started.workspaceAccessEnabled).toBe(false);
    expect(new Date(started.expiresAt).getTime() - new Date(started.createdAt).getTime()).toBe(900_000);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const row = await fresh.getRepository(Support).findOneByOrFail({ id: started.id });
      expect(row).toMatchObject({ staffUserId: f.actor.id, staffAuthSessionId: f.auth.id,
        targetOrganizationId: f.customer.id, serviceAccessVersion: 0, revokedAt: null });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: started.id, action: 'support_session.start' }))
        .toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
          newValue: { requestId: 'support-start-1' } });
      const ended = await f.service.end(started.id, f.actor.id, f.auth.id, 'support-end-1');
      expect(ended.revokedAt).toBeInstanceOf(Date);
      expect((await fresh.getRepository(Support).findOneByOrFail({ id: started.id })).revokedAt).toBeInstanceOf(Date);
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: started.id, action: 'support_session.end' }))
        .toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
          newValue: { requestId: 'support-end-1' } });
      await f.service.end(started.id, f.actor.id, f.auth.id);
      expect(await fresh.getRepository(Log).countBy({ entityId: started.id, action: 'support_session.end' })).toBe(1);
    } finally { await fresh.destroy(); }
  });

  it('does not reveal or revoke a support session from another verified staff login', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const secondLogin = await db.getRepository(AuthSession).save({ userId: f.actor.id,
      organizationId: f.operator.id, email: f.actor.email, authProvider: 'workos',
      providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    await expect(f.service.get(started.id, f.actor.id, secondLogin.id)).rejects.toThrow();
    await expect(f.service.end(started.id, f.actor.id, secondLogin.id)).rejects.toThrow();
    expect((await db.getRepository(Support).findOneByOrFail({ id: started.id })).revokedAt).toBeNull();
    expect(await db.getRepository(Log).countBy({ entityId: started.id, action: 'support_session.end' })).toBe(0);
  });

  it('rejects suspended customers, revoked staff sessions, and offboarded staff', async () => {
    const f = await fixture();
    await db.getRepository(Access).save({ organizationId: f.customer.id, status: 'suspended', version: 2,
      reason: 'Synthetic access pause', changedByUserId: f.actor.id });
    await expect(f.service.start(f.actor.id, f.auth.id, input(f.customer.id)))
      .rejects.toThrow('suspended');
    await db.getRepository(Access).update({ organizationId: f.customer.id }, { status: 'active', version: 3 });
    await db.getRepository(AuthSession).update({ id: f.auth.id }, { revokedAt: new Date() });
    await expect(f.service.start(f.actor.id, f.auth.id, input(f.customer.id)))
      .rejects.toThrow('expired');
    await db.getRepository(AuthSession).update({ id: f.auth.id }, { revokedAt: null });
    await db.getRepository(AppUser).update({ id: f.actor.id }, { isActive: false });
    await expect(f.service.start(f.actor.id, f.auth.id, input(f.customer.id)))
      .rejects.toThrow('operator access required');
    expect(await db.getRepository(Support).countBy({ targetOrganizationId: f.customer.id })).toBe(0);
  });

  it('rolls back the session record if the start audit cannot be written', async () => {
    const f = await fixture();
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.start' AND NEW.organization_id = '${f.customer.id}' THEN
        RAISE EXCEPTION 'synthetic support audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_audit()`);
    try {
      await expect(f.service.start(f.actor.id, f.auth.id, input(f.customer.id)))
        .rejects.toThrow('synthetic support audit failure');
      expect(await db.getRepository(Support).countBy({ targetOrganizationId: f.customer.id })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_support_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_audit()`);
    }
  });

  it('rolls back revocation if the end audit cannot be written', async () => {
    const f = await fixture();
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_end_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_session.end' AND NEW.entity_id = '${started.id}' THEN
        RAISE EXCEPTION 'synthetic support end audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_end_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_end_audit()`);
    try {
      await expect(f.service.end(started.id, f.actor.id, f.auth.id))
        .rejects.toThrow('synthetic support end audit failure');
      expect((await db.getRepository(Support).findOneByOrFail({ id: started.id })).revokedAt).toBeNull();
    } finally {
      await db.query(`DROP TRIGGER reject_support_end_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_end_audit()`);
    }
  });

  it('cannot start after a concurrent suspension acquires the customer lock first', async () => {
    const f = await fixture();
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT id FROM "${schema}"."organizations" WHERE id = $1 FOR UPDATE`, [f.customer.id]);
      const start = f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
      const settledWhileLocked = await Promise.race([
        start.then(() => true, () => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(settledWhileLocked).toBe(false);
      await runner.manager.getRepository(Access).save({ organizationId: f.customer.id,
        status: 'suspended', version: 1, reason: 'Synthetic concurrent suspension',
        changedByUserId: f.actor.id });
      await runner.commitTransaction();
      await expect(start).rejects.toThrow('suspended');
      expect(await db.getRepository(Support).countBy({ targetOrganizationId: f.customer.id })).toBe(0);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('reads one owned contact and commits a contact correction with a sanitized audit', async () => {
    const f = await fixture(true);
    const foreign = await fixture();
    const own = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Target contact', email: 'before@example.test', phone: '555-0101',
      notes: 'Private support note', defaultAddress: 'Private address' });
    const other = await db.getRepository(Customer).save({ organizationId: foreign.customer.id,
      name: 'Foreign contact', email: 'foreign@example.test', phone: '555-0199' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const read = await f.service.readCustomerContact(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, 'support-contact-read');
    expect(read.customer).toEqual(expect.objectContaining({ id: own.id, name: 'Target contact',
      email: 'before@example.test', phone: '555-0101' }));
    expect(read.customer).not.toHaveProperty('notes');
    expect(read.customer).not.toHaveProperty('defaultAddress');
    await expect(f.service.readCustomerContact(started.id, f.customer.id, other.id,
      f.actor.id, f.auth.id, started.capabilityToken)).rejects.toThrow('not found');
    const changed = await f.service.correctCustomerContact(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken,
      { expectedEmail: 'before@example.test', expectedPhone: '555-0101',
        email: 'after@example.test', phone: '555-0102' }, 'support-contact-change');
    expect(changed.customer).toMatchObject({ id: own.id, email: 'after@example.test', phone: '555-0102' });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: own.id }))
        .toMatchObject({ email: 'after@example.test', phone: '555-0102',
          notes: 'Private support note', defaultAddress: 'Private address' });
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: other.id }))
        .toMatchObject({ email: 'foreign@example.test', phone: '555-0199' });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: started.id,
        action: 'support_session.read_customer_contact' }))
        .toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
          newValue: { customerId: own.id, requestId: 'support-contact-read' } });
      const audit = await fresh.getRepository(Log).findOneByOrFail({ entityId: own.id,
        action: 'support_customer.correct_contact' });
      expect(audit).toMatchObject({ organizationId: f.customer.id, actorId: f.actor.id,
        newValue: { supportSessionId: started.id, targetOrganizationId: f.customer.id,
          requestId: 'support-contact-change' } });
      expect(JSON.stringify(audit)).not.toContain('before@example.test');
      expect(JSON.stringify(audit)).not.toContain('after@example.test');
      expect(JSON.stringify(audit)).not.toContain('555-0101');
      expect(JSON.stringify(audit)).not.toContain('555-0102');
    } finally { await fresh.destroy(); }
  });

  it('rejects stale, invalid, cross-tenant, disabled and ended contact corrections', async () => {
    const f = await fixture(true);
    const foreign = await fixture();
    const own = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Target contact', email: 'old@example.test', phone: '555-0101' });
    const other = await db.getRepository(Customer).save({ organizationId: foreign.customer.id,
      name: 'Foreign contact', email: 'foreign@example.test', phone: '555-0199' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const correction = { expectedEmail: 'old@example.test', expectedPhone: '555-0101',
      email: 'new@example.test', phone: '555-0102' };
    const args = [started.id, f.customer.id, own.id, f.actor.id, f.auth.id,
      started.capabilityToken] as const;
    await expect(f.service.correctCustomerContact(...args,
      { ...correction, expectedEmail: 'stale@example.test' })).rejects.toThrow('refresh');
    await expect(f.service.correctCustomerContact(...args,
      { ...correction, email: 'not-an-email' })).rejects.toThrow('Valid prior');
    await expect(f.service.correctCustomerContact(...args,
      { ...correction, phone: 'bad\nphone' })).rejects.toThrow('Valid prior');
    await expect(f.service.correctCustomerContact(started.id, f.customer.id, other.id,
      f.actor.id, f.auth.id, started.capabilityToken, correction)).rejects.toThrow('not found');
    await expect(f.service.correctCustomerContact(started.id, foreign.customer.id, own.id,
      f.actor.id, f.auth.id, started.capabilityToken, correction)).rejects.toThrow();
    await expect(f.service.correctCustomerContact(started.id, f.customer.id, own.id,
      foreign.actor.id, foreign.auth.id, started.capabilityToken, correction)).rejects.toThrow();
    await expect(f.service.correctCustomerContact(started.id, f.customer.id, own.id,
      f.actor.id, f.auth.id, 'a'.repeat(43), correction)).rejects.toThrow();
    const disabled = await fixture();
    const disabledCustomer = await db.getRepository(Customer).save({ organizationId: disabled.customer.id,
      name: 'Disabled contact', email: 'old@example.test', phone: '555-0101' });
    const disabledSession = await disabled.service.start(disabled.actor.id, disabled.auth.id,
      input(disabled.customer.id));
    await expect(disabled.service.correctCustomerContact(disabledSession.id, disabled.customer.id,
      disabledCustomer.id, disabled.actor.id, disabled.auth.id,
      disabledSession.capabilityToken, correction)).rejects.toThrow('disabled');
    await f.service.end(started.id, f.actor.id, f.auth.id);
    await expect(f.service.correctCustomerContact(...args, correction)).rejects.toThrow('expired');
    expect(await db.getRepository(Customer).findOneByOrFail({ id: own.id }))
      .toMatchObject({ email: 'old@example.test', phone: '555-0101' });
    expect(await db.getRepository(Log).countBy({ entityId: own.id,
      action: 'support_customer.correct_contact' })).toBe(0);
  });

  it('rolls back contact correction when audit persistence fails', async () => {
    const f = await fixture(true);
    const customer = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Audited contact', email: 'before@example.test', phone: '555-0101' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_support_contact_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'support_customer.correct_contact' AND NEW.entity_id = '${customer.id}' THEN
        RAISE EXCEPTION 'synthetic contact audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_support_contact_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_support_contact_audit()`);
    try {
      await expect(f.service.correctCustomerContact(started.id, f.customer.id, customer.id,
        f.actor.id, f.auth.id, started.capabilityToken,
        { expectedEmail: 'before@example.test', expectedPhone: '555-0101',
          email: 'after@example.test', phone: '555-0102' }))
        .rejects.toThrow('synthetic contact audit failure');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Customer).findOneByOrFail({ id: customer.id }))
          .toMatchObject({ email: 'before@example.test', phone: '555-0101' });
        expect(await fresh.getRepository(Log).countBy({ entityId: customer.id,
          action: 'support_customer.correct_contact' })).toBe(0);
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`DROP TRIGGER reject_support_contact_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_support_contact_audit()`);
    }
  });

  it('rejects an in-flight contact correction when suspension wins the organization lock', async () => {
    const f = await fixture(true);
    const customer = await db.getRepository(Customer).save({ organizationId: f.customer.id,
      name: 'Paused contact', email: 'before@example.test', phone: '555-0101' });
    const started = await f.service.start(f.actor.id, f.auth.id, input(f.customer.id));
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT id FROM "${schema}"."organizations" WHERE id = $1 FOR UPDATE`,
        [f.customer.id]);
      const write = f.service.correctCustomerContact(started.id, f.customer.id, customer.id,
        f.actor.id, f.auth.id, started.capabilityToken,
        { expectedEmail: 'before@example.test', expectedPhone: '555-0101',
          email: 'after@example.test', phone: '555-0102' });
      expect(await Promise.race([write.then(() => true, () => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))])).toBe(false);
      await runner.manager.getRepository(Access).save({ organizationId: f.customer.id,
        status: 'suspended', version: 1, reason: 'Synthetic contact suspension',
        changedByUserId: f.actor.id });
      await runner.commitTransaction();
      await expect(write).rejects.toThrow('state changed');
      expect(await db.getRepository(Customer).findOneByOrFail({ id: customer.id }))
        .toMatchObject({ email: 'before@example.test', phone: '555-0101' });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('rehearses the support-session migration up and down in an isolated schema', async () => {
    const migrationSchema = `trovan6_support_migration_${randomUUID().replace(/-/g, '')}`;
    await db.query(`CREATE SCHEMA "${migrationSchema}"`);
    const migrationDb = await new DataSource({ type: 'postgres', url, schema: migrationSchema,
      extra: { options: `-c search_path=${migrationSchema},public` },
      entities: [Organization, AppUser, AuthSession] }).initialize();
    const runner = migrationDb.createQueryRunner();
    try {
      await migrationDb.synchronize();
      const Migration = compiled('database/migrations/1790037000000-StaffSupportSessions.js').StaffSupportSessions1790037000000;
      await runner.connect();
      await new Migration().up(runner);
      expect(await runner.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'staff_support_sessions'`, [migrationSchema]))
        .toEqual(expect.arrayContaining([{ column_name: 'staff_auth_session_id' },
          { column_name: 'target_organization_id' }, { column_name: 'expires_at' },
          { column_name: 'service_access_version' }]));
      await new Migration().down(runner);
      expect(await runner.query('SELECT to_regclass($1) AS relation', [`${migrationSchema}.staff_support_sessions`]))
        .toEqual([{ relation: null }]);
    } finally {
      await runner.release();
      await migrationDb.destroy();
      await db.query(`DROP SCHEMA "${migrationSchema}" CASCADE`);
    }
  });
});
