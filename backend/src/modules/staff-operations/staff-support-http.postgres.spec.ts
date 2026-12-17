import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('staff support capability HTTP boundary with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (file: string) => require(join(process.cwd(), 'dist/backend/src', file));
  const schema = 'trovan6_staff_support_http';
  const secret = 'synthetic-staff-support-http-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  const settings: Record<string, string> = {
    JWT_SECRET: secret,
    TROVAN_OPERATOR_WORKOS_USER_IDS: 'user_synthetic_staff_support',
    TROVAN_SUPPORT_READS_ENABLED: 'true',
    TROVAN_SUPPORT_WRITES_ENABLED: 'true',
    TROVAN_REVENUE_TERMS_ENABLED: 'true',
    TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS: 'user_synthetic_staff_support',
    TROVAN_APPROVED_EVALUATIONS_ENABLED: 'true',
    TROVAN_EVALUATION_APPROVER_WORKOS_USER_IDS: 'user_synthetic_staff_support',
  };
  const config = { get: (key: string, fallback?: unknown) => settings[key] ?? fallback };
  let db: DataSource;
  let app: INestApplication;
  let entities: any[];
  let Organization: any; let User: any; let Membership: any; let Session: any;
  let Support: any; let Log: any; let Access: any; let Job: any; let Customer: any; let Link: any;
  let Route: any; let RunStop: any; let Driver: any; let Vehicle: any; let DispatchException: any;
  let Version: any; let Event: any; let Reroute: any; let DispatchService: any;
  let ApiKey: any; let WebhookEndpoint: any; let WebhookDelivery: any; let PlatformService: any;
  let ContractEvent: any; let EvaluationEvent: any;
  let staff: Awaited<ReturnType<typeof identity>>;
  let customerOwner: Awaited<ReturnType<typeof identity>>;
  let customerA: any; let customerB: any;

  async function identity(organizationId: string, externalId: string) {
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic identity', authProvider: 'workos', externalId });
    await db.getRepository(Membership).save({ userId: user.id, organizationId,
      role: 'OWNER', roles: ['OWNER'] });
    const session = await db.getRepository(Session).save({ userId: user.id, organizationId,
      email: user.email, authProvider: 'workos', providerSessionId: `session_${randomUUID()}`,
      roles: ['OWNER'] });
    const token = signer.sign({ sub: user.id, email: user.email, sid: session.id,
      organizationId, roles: ['OWNER'], authProvider: 'workos',
      authAudience: organizationId === settings.TROVAN_OPERATOR_ORGANIZATION_ID ? 'staff' : 'customer' }, { expiresIn: '1h' });
    return { user, session, token };
  }

  async function tokenForNewStaffLogin(actor: Awaited<ReturnType<typeof identity>>) {
    const organizationId = settings.TROVAN_OPERATOR_ORGANIZATION_ID;
    const session = await db.getRepository(Session).save({ userId: actor.user.id,
      organizationId, email: actor.user.email, authProvider: 'workos',
      providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    return signer.sign({ sub: actor.user.id, email: actor.user.email, sid: session.id,
      organizationId, roles: ['OWNER'], authProvider: 'workos', authAudience: 'staff' },
    { expiresIn: '1h' });
  }

  async function scopedWriteFixture(reason: string) {
    const actor = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_staff_support');
    const customer = await db.getRepository(Customer).save({ organizationId: customerA.id,
      name: 'Scoped correction customer', email: 'before@example.test', phone: '555-0130' });
    const vehicle = await db.getRepository(Vehicle).save({ organizationId: customerA.id,
      make: 'Synthetic', model: 'Support van', year: 2026,
      licensePlate: `TEST-${randomUUID().slice(0, 8)}` });
    const driver = await db.getRepository(Driver).save({ organizationId: customerA.id,
      firstName: 'Scoped', lastName: 'Driver', email: `${randomUUID()}@example.test`,
      phone: '555-0131', licenseNumber: `TEST-${randomUUID()}`,
      licenseExpiryDate: new Date('2031-01-01') });
    const route = await db.getRepository(Route).save({ organizationId: customerA.id,
      vehicleId: vehicle.id, jobIds: [], jobCount: 0, routeData: {
        data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
        planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
      } });
    const exception = await db.getRepository(DispatchException).save({ organizationId: customerA.id,
      routeId: route.id, code: 'STOP_FAILED', status: 'OPEN', message: 'Private support note' });
    const started = await request(app.getHttpServer()).post('/api/staff/support-sessions')
      .auth(actor.token, { type: 'bearer' })
      .send({ organizationId: customerA.id, reason }).expect(201);
    const base = `/api/staff/support-sessions/${started.body.id}/organizations/${customerA.id}`;
    return { actor, customer, vehicle, driver, route, exception, started,
      writes: [
        { path: `${base}/customers/${customer.id}/contact`,
          body: { expectedEmail: customer.email, expectedPhone: customer.phone,
            email: 'after@example.test', phone: '555-0132' } },
        { path: `${base}/exceptions/${exception.id}/acknowledge`,
          body: { expectedRevision: exception.revision } },
        { path: `${base}/routes/${route.id}/driver`,
          body: { driverId: driver.id, expectedUpdatedAt: route.updatedAt.toISOString() } },
      ] };
  }

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Support = compiled('modules/staff-operations/entities/staff-support-session.entity.js').StaffSupportSession;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Link = compiled('modules/dispatch/entities/public-tracking-link.entity.js').PublicTrackingLink;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    RunStop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    DispatchException = compiled('modules/dispatch/entities/dispatch-exception.entity.js').DispatchException;
    Version = compiled('modules/dispatch/entities/route-version.entity.js').RouteVersion;
    Event = compiled('modules/dispatch/entities/dispatch-event.entity.js').DispatchEvent;
    Reroute = compiled('modules/dispatch/entities/reroute-request.entity.js').RerouteRequest;
    DispatchService = compiled('modules/dispatch/dispatch.service.js').DispatchService;
    ApiKey = compiled('modules/platform/entities/api-key.entity.js').ApiKey;
    WebhookEndpoint = compiled('modules/platform/entities/webhook-endpoint.entity.js').WebhookEndpoint;
    WebhookDelivery = compiled('modules/platform/entities/webhook-delivery.entity.js').WebhookDelivery;
    PlatformService = compiled('modules/platform/platform.service.js').PlatformService;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    ContractEvent = compiled('modules/staff-operations/entities/pilot-contract-event.entity.js').PilotContractEvent;
    EvaluationEvent = compiled('modules/staff-operations/entities/pilot-evaluation-event.entity.js').PilotEvaluationEvent;
    const Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    const Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    entities = [Organization, User, Membership, Session, Support, Log, Access, Revocation, Job, Customer,
      Link, Route, RunStop, Driver, Vehicle, Shift, DispatchException, Version, Event, Reroute,
      ApiKey, WebhookEndpoint, WebhookDelivery,
      ContractEvent, EvaluationEvent];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();

    const internal = await db.getRepository(Organization).save({ name: 'Synthetic Trovan internal', slug: randomUUID() });
    settings.TROVAN_OPERATOR_ORGANIZATION_ID = internal.id;
    customerA = await db.getRepository(Organization).save({ name: 'Synthetic customer A', slug: randomUUID(),
      serviceTimezone: 'America/Denver', settings: { privateLabel: 'do-not-expose' } });
    customerB = await db.getRepository(Organization).save({ name: 'Synthetic customer B', slug: randomUUID(),
      serviceTimezone: 'America/Chicago', settings: { privateLabel: 'do-not-expose' } });
    staff = await identity(internal.id, 'user_synthetic_staff_support');
    customerOwner = await identity(customerA.id, 'user_synthetic_customer_owner');

    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const Controller = compiled('modules/staff-operations/staff-support-sessions.controller.js').StaffSupportSessionsController;
    const Service = compiled('modules/staff-operations/staff-support-sessions.service.js').StaffSupportSessionsService;
    const StaffController = compiled('modules/staff-operations/staff-operations.controller.js').StaffOperationsController;
    const StaffService = compiled('modules/staff-operations/staff-operations.service.js').StaffOperationsService;
    const RevenueController = compiled('modules/staff-operations/staff-revenue.controller.js').StaffRevenueController;
    const RevenueService = compiled('modules/staff-operations/staff-revenue.service.js').StaffRevenueService;
    const OperatorGuard = compiled('modules/marketing-leads/platform-operator.guard.js').PlatformOperatorGuard;
    const platform = new PlatformService(db.getRepository(ApiKey), db.getRepository(WebhookEndpoint),
      db.getRepository(WebhookDelivery), config);
    const repo = (entity: any) => db.getRepository(entity);
    const dispatchConfig = { get: (key: string, fallback?: unknown) => key === 'ROUTING_SERVICE_URL'
      ? 'http://127.0.0.1:1' : key === 'DISPATCH_EVENT_RETENTION_DAYS' ? '0' : fallback };
    const Presentation = compiled('modules/dispatch/services/dispatch-presentation.service.js').DispatchPresentationService;
    const Events = compiled('modules/dispatch/services/dispatch-events.service.js').DispatchEventsService;
    const Versioning = compiled('modules/dispatch/services/route-versioning.service.js').RouteVersioningService;
    const Optimizer = compiled('modules/dispatch/services/dispatch-optimizer-state.service.js').DispatchOptimizerStateService;
    const presentation = new Presentation();
    const events = new Events(repo(Event), dispatchConfig);
    const versions = new Versioning(repo(Route), repo(Version), events, presentation);
    const optimizer = new Optimizer(repo(Event), events);
    const dispatch = new DispatchService(repo(Route), repo(Vehicle), repo(Driver), repo(Job),
      repo(Reroute), repo(Event), repo(Version), { post: vi.fn() }, dispatchConfig,
      { emitRouteUpdated: vi.fn() }, {}, events, presentation, versions, optimizer);
    const module = await Test.createTestingModule({
      controllers: [Controller, StaffController, RevenueController],
      providers: [
        OperatorGuard,
        { provide: ConfigService, useValue: config },
        { provide: getRepositoryToken(User), useValue: db.getRepository(User) },
        { provide: Service, useValue: new Service(db, config, platform, dispatch) },
        { provide: RevenueService, useValue: new RevenueService(db, config) },
        { provide: StaffService, useValue: new StaffService(db, config, {
          getStaffBillingEvidence: async () => ({ state: 'unknown', source: 'not_refreshed' }),
        }) },
        { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  it('confirms scoped availability without customer payload, and denies suspension, restored service and staff revocation', async () => {
    const server = app.getHttpServer();
    const target = await db.getRepository(Organization).save({ name: 'Synthetic availability tenant', slug: randomUUID() });
    const actor = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID, 'user_synthetic_staff_support');
    const start = async () => (await request(server).post('/api/staff/support-sessions')
      .auth(actor.token, { type: 'bearer' }).send({ organizationId: target.id,
        reason: 'Check support liveness for synthetic tenant' }).expect(201)).body;
    const first = await start();
    const probe = (session: typeof first, targetId = target.id, token = actor.token) =>
      request(server).get(`/api/staff/support-sessions/${session.id}`).query({ availabilityFor: targetId })
        .auth(token, { type: 'bearer' }).set('x-trovan-support-capability', session.capabilityToken);
    const authorized = await probe(first).expect(200);
    expect(authorized.headers['cache-control']).toBe('no-store');
    expect(authorized.body).toEqual({ supportSession: { id: first.id, expiresAt: first.expiresAt } });
    await probe(first, customerB.id).expect(403);
    await probe(first, target.id, customerOwner.token).expect(403);
    await probe(first, target.id, await tokenForNewStaffLogin(actor)).expect(403);
    const access = await db.getRepository(Access).save({ organizationId: target.id, status: 'suspended', version: 1 });
    await probe(first).expect(403);
    await db.getRepository(Access).save({ ...access, status: 'active', version: 2 });
    await probe(first).expect(403);
    const second = await start();
    await probe(second).expect(200);
    await db.getRepository(Session).update({ id: actor.session.id }, { revokedAt: new Date() });
    await probe(second).expect(401);
  });

  it('denies direct support entry and all customer-data operations when backend reads are disabled', async () => {
    const server = app.getHttpServer();
    const customer = await db.getRepository(Customer).save({ organizationId: customerA.id,
      name: 'Synthetic gate customer' });
    const body = { organizationId: customerA.id, reason: 'Investigating customer-reported route issue' };
    try {
      settings.TROVAN_SUPPORT_READS_ENABLED = 'false';
      await request(server).post('/api/staff/support-sessions')
        .auth(staff.token, { type: 'bearer' }).send(body).expect(403);
      settings.TROVAN_SUPPORT_READS_ENABLED = 'true';
      const started = await request(server).post('/api/staff/support-sessions')
        .auth(staff.token, { type: 'bearer' }).send(body).expect(201);
      const base = `/api/staff/support-sessions/${started.body.id}/organizations/${customerA.id}`;
      settings.TROVAN_SUPPORT_READS_ENABLED = 'false';
      await request(server).get(`${base}/profile`).auth(staff.token, { type: 'bearer' })
        .set('x-trovan-support-capability', started.body.capabilityToken).expect(403);
      await request(server).patch(`${base}/customers/${customer.id}/name`)
        .auth(staff.token, { type: 'bearer' })
        .set('x-trovan-support-capability', started.body.capabilityToken)
        .send({ expectedName: customer.name, name: 'Must not be saved' }).expect(403);
      expect((await db.getRepository(Customer).findOneByOrFail({ id: customer.id })).name).toBe(customer.name);
      const metadata = await request(server).get(`/api/staff/support-sessions/${started.body.id}`)
        .auth(staff.token, { type: 'bearer' }).expect(200);
      expect(metadata.body.workspaceAccessEnabled).toBe(false);
      const ended = await request(server).delete(`/api/staff/support-sessions/${started.body.id}`)
        .auth(staff.token, { type: 'bearer' }).expect(200);
      expect(ended.body.revokedAt).toBeTruthy();
    } finally {
      settings.TROVAN_SUPPORT_READS_ENABLED = 'true';
      await db.getRepository(Customer).delete(customer.id);
    }
  });

  it('requires the originating staff login, one target, and the one-time secret for a real scoped read', async () => {
    const server = app.getHttpServer();
    const jobInput = (organizationId: string, customerName: string) => ({
      organizationId, customerName, pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      timeWindowStart: new Date('2026-09-23T12:00:00Z'),
      timeWindowEnd: new Date('2026-09-23T14:00:00Z'),
      customerPhone: '555-0000', notes: 'Private customer note',
    });
    const ownJob = await db.getRepository(Job).save(jobInput(customerA.id, 'Target company job'));
    await db.getRepository(Job).save(jobInput(customerB.id, 'Foreign company job'));
    const ownRoute = await db.getRepository(Route).save({ organizationId: customerA.id,
      jobIds: [ownJob.id], jobCount: 1, notes: 'Private customer route note',
      routeData: { accessCode: 'never-return' } });
    await db.getRepository(RunStop).save({ organizationId: customerA.id,
      routeId: ownRoute.id, jobId: ownJob.id, jobStopId: randomUUID(), stopSequence: 1,
      status: 'ARRIVED', notes: 'Private driver status note' });
    const foreignRoute = await db.getRepository(Route).save({ organizationId: customerB.id,
      jobIds: [], jobCount: 0, notes: 'Foreign company route' });
    const ownException = await db.getRepository(DispatchException).save({ organizationId: customerA.id,
      routeId: ownRoute.id, code: 'PRIVATE-ACCESS-CODE', message: 'Private exception note',
      details: { accessCode: 'never-return' }, status: 'OPEN' });
    await db.getRepository(DispatchException).save({ organizationId: customerB.id,
      routeId: foreignRoute.id, code: 'STOP_FAILED', message: 'Foreign exception', status: 'OPEN' });
    const ownCustomer = await db.getRepository(Customer).save({ organizationId: customerA.id,
      name: 'Original customer', email: 'private@example.test' });
    await db.getRepository(Customer).save({ organizationId: customerB.id, name: 'Foreign customer' });
    const ownDriver = await db.getRepository(Driver).save({ organizationId: customerA.id,
      firstName: 'Synthetic', lastName: 'Driver', email: `${randomUUID()}@example.test`,
      phone: '555-PRIVATE', licenseNumber: `PRIVATE-${randomUUID()}`,
      licenseExpiryDate: new Date('2031-01-01'), currentLocation: { lat: 38.1, lng: -90.1 } });
    await db.getRepository(Driver).save({ organizationId: customerB.id,
      firstName: 'Foreign', lastName: 'Driver', email: `${randomUUID()}@example.test`,
      phone: '555-PRIVATE', licenseNumber: `PRIVATE-${randomUUID()}`,
      licenseExpiryDate: new Date('2031-01-01'), currentLocation: { lat: 38.2, lng: -90.2 } });
    const ownVehicle = await db.getRepository(Vehicle).save({ organizationId: customerA.id,
      make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `PRIVATE-${randomUUID().slice(0, 8)}`, vin: 'PRIVATEVIN1234567',
      currentLocation: { lat: 38.1, lng: -90.1 } });
    await db.getRepository(Vehicle).save({ organizationId: customerB.id,
      make: 'Foreign', model: 'Van', year: 2026,
      licensePlate: `PRIVATE-${randomUUID().slice(0, 8)}`, vin: 'PRIVATEVIN1234567',
      currentLocation: { lat: 38.2, lng: -90.2 } });
    const start = await request(server).post('/api/staff/support-sessions')
      .auth(staff.token, { type: 'bearer' })
      .send({ organizationId: customerA.id, reason: 'Investigating customer-reported routing issue' })
      .expect(201);
    expect(start.body.capabilityToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(start.headers['cache-control']).toBe('no-store');
    expect(start.body.workspaceAccessEnabled).toBe(false);
    const path = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/profile`;
    const response = await request(server).get(path).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.organization).toMatchObject({ id: customerA.id, serviceTimezone: 'America/Denver' });
    expect(response.body.organization).not.toHaveProperty('settings');
    expect(response.body.supportSession.id).toBe(start.body.id);
    const activityPath = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/activity`;
    const activity = await request(server).get(activityPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(activity.headers['cache-control']).toBe('no-store');
    expect(activity.body.supportSession.id).toBe(start.body.id);
    expect(activity.body.activity.map((entry: any) => entry.action)).toEqual(expect.arrayContaining([
      'support_session.start', 'support_session.read_organization_profile',
    ]));
    expect(activity.body.activity.every((entry: any) => Object.keys(entry).sort().join(',') ===
      'action,actorId,createdAt,entityId,entityType,id')).toBe(true);
    expect(JSON.stringify(activity.body)).not.toContain('privateLabel');
    await request(server).get(activityPath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(activityPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', 'A'.repeat(43)).expect(403);
    const jobsPath = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/jobs`;
    const jobs = await request(server).get(jobsPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(jobs.body.jobs).toEqual([expect.objectContaining({ id: ownJob.id, customerName: 'Target company job' })]);
    expect(jobs.body.jobs[0]).not.toHaveProperty('customerPhone');
    expect(jobs.body.jobs[0]).not.toHaveProperty('notes');
    expect(jobs.body.jobs[0]).not.toHaveProperty('pickupAddress');
    const jobCorrectionPath = `${jobsPath}/${ownJob.id}/customer-name`;
    const correctedJob = await request(server).patch(jobCorrectionPath)
      .auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedRevision: ownJob.revision, expectedCustomerName: 'Target company job',
        customerName: 'Corrected job label' }).expect(200);
    expect(correctedJob.headers['cache-control']).toBe('no-store');
    expect(correctedJob.body.job).toMatchObject({ id: ownJob.id, customerName: 'Corrected job label',
      revision: ownJob.revision + 1 });
    expect(correctedJob.body.job).not.toHaveProperty('notes');
    await request(server).patch(jobCorrectionPath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedRevision: ownJob.revision + 1, expectedCustomerName: 'Corrected job label',
        customerName: 'Customer cannot use staff action' }).expect(403);
    await request(server).patch(jobCorrectionPath.replace(customerA.id, customerB.id))
      .auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedRevision: ownJob.revision + 1, expectedCustomerName: 'Corrected job label',
        customerName: 'Wrong target' }).expect(403);
    await request(server).patch(jobCorrectionPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedRevision: ownJob.revision, expectedCustomerName: 'Target company job',
        customerName: 'Stale edit' }).expect(409);
    const routesPath = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/routes`;
    const routes = await request(server).get(routesPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(routes.headers['cache-control']).toBe('no-store');
    expect(routes.body.routes).toEqual([expect.objectContaining({ id: ownRoute.id, jobCount: 1 })]);
    expect(routes.body.routes[0]).not.toHaveProperty('routeData');
    expect(routes.body.routes[0]).not.toHaveProperty('notes');
    expect(routes.body.routes[0]).not.toHaveProperty('jobIds');
    const exceptionsPath = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/exceptions`;
    const exceptions = await request(server).get(exceptionsPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(exceptions.headers['cache-control']).toBe('no-store');
    expect(exceptions.body.exceptions).toEqual([expect.objectContaining({ id: ownException.id,
      routeId: ownRoute.id, code: 'OTHER', status: 'OPEN' })]);
    expect(Object.keys(exceptions.body.exceptions[0]).sort())
      .toEqual(['code', 'createdAt', 'id', 'revision', 'routeId', 'status', 'updatedAt']);
    expect(JSON.stringify(exceptions.body)).not.toMatch(/Private exception|never-return|PRIVATE-ACCESS-CODE|Foreign exception/);
    await request(server).get(exceptionsPath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(exceptionsPath.replace(customerA.id, customerB.id))
      .auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(exceptionsPath).auth(staff.token, { type: 'bearer' }).expect(403);
    for (const [kind, ownId, privateFields] of [
      ['drivers', ownDriver.id, ['email', 'phone', 'licenseNumber', 'currentLocation']],
      ['vehicles', ownVehicle.id, ['vin', 'licensePlate', 'currentLocation']],
    ] as const) {
      const rosterPath = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/${kind}`;
      const roster = await request(server).get(rosterPath).auth(staff.token, { type: 'bearer' })
        .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
      expect(roster.headers['cache-control']).toBe('no-store');
      expect(roster.body[kind]).toEqual([expect.objectContaining({ id: ownId })]);
      for (const field of privateFields) expect(roster.body[kind][0]).not.toHaveProperty(field);
      await request(server).get(rosterPath).auth(customerOwner.token, { type: 'bearer' })
        .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
      await request(server).get(rosterPath.replace(customerA.id, customerB.id))
        .auth(staff.token, { type: 'bearer' })
        .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
      await request(server).get(rosterPath).auth(staff.token, { type: 'bearer' }).expect(403);
    }
    const routeDetailPath = `${routesPath}/${ownRoute.id}`;
    const detail = await request(server).get(routeDetailPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(detail.headers['cache-control']).toBe('no-store');
    expect(detail.body.route).toMatchObject({ id: ownRoute.id, jobCount: 1 });
    expect(detail.body.jobs).toEqual([expect.objectContaining({ id: ownJob.id,
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery' })]);
    expect(detail.body.route).not.toHaveProperty('routeData');
    expect(detail.body.jobs[0]).not.toHaveProperty('notes');
    expect(detail.body.stops).toEqual([expect.objectContaining({ sequence: 1,
      jobId: ownJob.id, status: 'ARRIVED' })]);
    expect(detail.body.stops[0]).not.toHaveProperty('notes');
    expect(JSON.stringify(detail.body)).not.toContain('Private driver status note');
    await request(server).get(routeDetailPath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(`${routesPath}/${foreignRoute.id}`).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(404);
    await request(server).get(routesPath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(routesPath.replace(customerA.id, customerB.id))
      .auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    const customersPath = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/customers`;
    const customers = await request(server).get(customersPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(customers.body.customers).toEqual([expect.objectContaining({ id: ownCustomer.id,
      name: 'Original customer' })]);
    expect(customers.body.customers[0]).not.toHaveProperty('email');
    const renamePath = `${customersPath}/${ownCustomer.id}/name`;
    const renamed = await request(server).patch(renamePath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedName: 'Original customer', name: 'Corrected customer' }).expect(200);
    expect(renamed.body.customer).toMatchObject({ id: ownCustomer.id, name: 'Corrected customer' });
    settings.TROVAN_SUPPORT_WRITES_ENABLED = 'false';
    try {
      await request(server).patch(jobCorrectionPath).auth(staff.token, { type: 'bearer' })
        .set('x-trovan-support-capability', start.body.capabilityToken)
        .send({ expectedRevision: ownJob.revision + 1,
          expectedCustomerName: 'Corrected job label', customerName: 'Disabled job correction' })
        .expect(403);
      await request(server).patch(renamePath).auth(staff.token, { type: 'bearer' })
        .set('x-trovan-support-capability', start.body.capabilityToken)
        .send({ expectedName: 'Corrected customer', name: 'Disabled correction' }).expect(403);
      expect(await db.getRepository(Customer).findOneByOrFail({ id: ownCustomer.id }))
        .toMatchObject({ name: 'Corrected customer' });
    } finally {
      settings.TROVAN_SUPPORT_WRITES_ENABLED = 'true';
    }
    await request(server).patch(renamePath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedName: 'Original customer', name: 'Stale name' }).expect(409);
    await request(server).get(`/api/staff/support-sessions/${start.body.id}`)
      .auth(staff.token, { type: 'bearer' }).expect(200)
      .then(({ body }) => expect(body.capabilityToken).toBeUndefined());

    await request(server).get(path).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', 'a'.repeat(43)).expect(403);
    await request(server).get(`/api/staff/support-sessions/${start.body.id}/organizations/${customerB.id}/profile`)
      .auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(path).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(jobsPath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(customersPath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).patch(renamePath).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedName: 'Corrected customer', name: 'Forbidden correction' }).expect(403);
    await request(server).patch(renamePath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', 'a'.repeat(43))
      .send({ expectedName: 'Corrected customer', name: 'Wrong secret' }).expect(403);
    await request(server).get(`/api/staff/support-sessions/${start.body.id}/organizations/${customerB.id}/jobs`)
      .auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);

    const secondStaffLogin = await db.getRepository(Session).save({ userId: staff.user.id,
      organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID, email: staff.user.email,
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    const secondToken = signer.sign({ sub: staff.user.id, email: staff.user.email,
      sid: secondStaffLogin.id, organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      roles: ['OWNER'], authProvider: 'workos', authAudience: 'staff' }, { expiresIn: '1h' });
    await request(server).get(path).auth(secondToken, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(jobsPath).auth(secondToken, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).patch(renamePath).auth(secondToken, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedName: 'Corrected customer', name: 'Second login' }).expect(403);
    await request(server).patch(jobCorrectionPath).auth(secondToken, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedRevision: ownJob.revision + 1,
        expectedCustomerName: 'Corrected job label', customerName: 'Second login' }).expect(403);
    await db.getRepository(Session).update({ id: staff.session.id }, { revokedAt: new Date() });
    await request(server).get(path).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(401);
    await request(server).get(jobsPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(401);
    await request(server).patch(renamePath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedName: 'Corrected customer', name: 'After revocation' }).expect(401);
    await request(server).patch(jobCorrectionPath).auth(staff.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ expectedRevision: ownJob.revision + 1,
        expectedCustomerName: 'Corrected job label', customerName: 'After revocation' }).expect(401);

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: start.body.id,
        action: 'support_session.read_organization_profile' }))
        .toMatchObject({ organizationId: customerA.id, actorId: staff.user.id });
      expect(await fresh.getRepository(Log).countBy({ entityId: start.body.id,
        action: 'support_session.read_organization_profile' })).toBe(1);
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: start.body.id,
        action: 'support_session.read_recent_jobs' }))
        .toMatchObject({ organizationId: customerA.id, actorId: staff.user.id,
          newValue: { resultCount: 1 } });
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: ownCustomer.id }))
        .toMatchObject({ name: 'Corrected customer', email: 'private@example.test' });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: ownJob.id }))
        .toMatchObject({ customerName: 'Corrected job label', notes: 'Private customer note',
          revision: ownJob.revision + 1 });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: ownJob.id,
        action: 'support_job.correct_customer_name' })).toMatchObject({
          organizationId: customerA.id, actorId: staff.user.id,
          previousValue: { customerName: 'Target company job', revision: ownJob.revision },
          newValue: { customerName: 'Corrected job label', revision: ownJob.revision + 1,
            supportSessionId: start.body.id },
        });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: ownCustomer.id,
        action: 'support_customer.rename' })).toMatchObject({ organizationId: customerA.id,
          actorId: staff.user.id, previousValue: { name: 'Original customer' },
          newValue: { name: 'Corrected customer', supportSessionId: start.body.id } });
    } finally { await fresh.destroy(); }
  });

  it('binds a customer-name correction to the originating staff login and audits fresh readback', async () => {
    const server = app.getHttpServer();
    const actor = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_staff_support');
    const secondLoginToken = await tokenForNewStaffLogin(actor);
    const own = await db.getRepository(Customer).save({ organizationId: customerA.id,
      name: 'HTTP original name', email: 'keep@example.test', notes: 'Do not expose this note' });
    const foreign = await db.getRepository(Customer).save({ organizationId: customerB.id,
      name: 'Foreign HTTP name' });
    const started = await request(server).post('/api/staff/support-sessions')
      .auth(actor.token, { type: 'bearer' })
      .send({ organizationId: customerA.id, reason: 'Correcting a customer name for support ticket SUP-104' })
      .expect(201);
    const base = `/api/staff/support-sessions/${started.body.id}/organizations/${customerA.id}/customers`;
    const path = `${base}/${own.id}/name`;
    const capability = started.body.capabilityToken;
    const edit = { expectedName: 'HTTP original name', name: 'HTTP corrected name' };

    await request(server).patch(path).send(edit).expect(401);
    await request(server).patch(path).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(403);
    await request(server).patch(path).auth(secondLoginToken, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(403);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .send(edit).expect(403);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', 'A'.repeat(43)).send(edit).expect(403);
    await request(server).patch(path.replace(customerA.id, customerB.id))
      .auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(403);
    await request(server).patch(`${base}/${foreign.id}/name`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability)
      .send({ expectedName: foreign.name, name: 'Must not cross tenants' }).expect(404);
    settings.TROVAN_SUPPORT_WRITES_ENABLED = 'false';
    try {
      await request(server).patch(path).auth(actor.token, { type: 'bearer' })
        .set('x-trovan-support-capability', capability).send(edit).expect(403);
    } finally { settings.TROVAN_SUPPORT_WRITES_ENABLED = 'true'; }

    const changed = await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit)
      .expect('Cache-Control', 'no-store').expect(200);
    expect(changed.body.customer).toMatchObject({ id: own.id, name: edit.name });
    expect(Object.keys(changed.body.customer).sort()).toEqual(['id', 'name', 'updatedAt']);
    expect(JSON.stringify(changed.body)).not.toContain('Do not expose this note');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: own.id }))
        .toMatchObject({ name: edit.name, email: 'keep@example.test', notes: 'Do not expose this note' });
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: foreign.id }))
        .toMatchObject({ name: foreign.name });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: own.id,
        action: 'support_customer.rename' })).toMatchObject({ organizationId: customerA.id,
          actorId: actor.user.id, previousValue: { name: edit.expectedName },
          newValue: { name: edit.name, supportSessionId: started.body.id,
            targetOrganizationId: customerA.id } });
    } finally { await fresh.destroy(); }
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(409);
    await db.getRepository(Support).update({ id: started.body.id }, { expiresAt: new Date(Date.now() - 1000) });
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability)
      .send({ expectedName: edit.name, name: 'Too late' }).expect(403);
  });

  it('binds a job-label correction to the originating staff login and audits fresh readback', async () => {
    const server = app.getHttpServer();
    const actor = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_staff_support');
    const secondLoginToken = await tokenForNewStaffLogin(actor);
    const own = await db.getRepository(Job).save({ organizationId: customerA.id,
      customerName: 'HTTP original job label', pickupAddress: 'Synthetic pickup',
      deliveryAddress: 'Synthetic delivery', notes: 'Private job note',
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T11:00:00Z') });
    const foreign = await db.getRepository(Job).save({ organizationId: customerB.id,
      customerName: 'Foreign HTTP job label', pickupAddress: 'Synthetic pickup',
      deliveryAddress: 'Synthetic delivery',
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T11:00:00Z') });
    const started = await request(server).post('/api/staff/support-sessions')
      .auth(actor.token, { type: 'bearer' })
      .send({ organizationId: customerA.id, reason: 'Correcting an unstarted job label for support ticket SUP-105' })
      .expect(201);
    const base = `/api/staff/support-sessions/${started.body.id}/organizations/${customerA.id}/jobs`;
    const path = `${base}/${own.id}/customer-name`;
    const capability = started.body.capabilityToken;
    const edit = { expectedRevision: own.revision, expectedCustomerName: own.customerName,
      customerName: 'HTTP corrected job label' };

    await request(server).patch(path).send(edit).expect(401);
    await request(server).patch(path).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(403);
    await request(server).patch(path).auth(secondLoginToken, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(403);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .send(edit).expect(403);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', 'A'.repeat(43)).send(edit).expect(403);
    await request(server).patch(path.replace(customerA.id, customerB.id))
      .auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(403);
    await request(server).patch(`${base}/${foreign.id}/customer-name`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability)
      .send({ ...edit, expectedCustomerName: foreign.customerName }).expect(404);
    settings.TROVAN_SUPPORT_WRITES_ENABLED = 'false';
    try {
      await request(server).patch(path).auth(actor.token, { type: 'bearer' })
        .set('x-trovan-support-capability', capability).send(edit).expect(403);
    } finally { settings.TROVAN_SUPPORT_WRITES_ENABLED = 'true'; }

    const changed = await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit)
      .expect('Cache-Control', 'no-store').expect(200);
    expect(changed.body.job).toMatchObject({ id: own.id, customerName: edit.customerName,
      revision: own.revision + 1 });
    expect(Object.keys(changed.body.job).sort()).toEqual(['customerName', 'id', 'revision',
      'status', 'updatedAt']);
    expect(JSON.stringify(changed.body)).not.toContain('Private job note');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: own.id }))
        .toMatchObject({ customerName: edit.customerName, notes: 'Private job note',
          revision: own.revision + 1 });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: foreign.id }))
        .toMatchObject({ customerName: foreign.customerName });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: own.id,
        action: 'support_job.correct_customer_name' })).toMatchObject({ organizationId: customerA.id,
          actorId: actor.user.id,
          previousValue: { customerName: edit.expectedCustomerName, revision: edit.expectedRevision },
          newValue: { customerName: edit.customerName, revision: own.revision + 1,
            supportSessionId: started.body.id, targetOrganizationId: customerA.id } });
    } finally { await fresh.destroy(); }
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send(edit).expect(409);
    await db.getRepository(Support).update({ id: started.body.id }, { expiresAt: new Date(Date.now() - 1000) });
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability)
      .send({ ...edit, expectedRevision: own.revision + 1,
        expectedCustomerName: edit.customerName, customerName: 'Too late' }).expect(403);
  });

  it('requires the initiating staff JWT and support capability for contact read and correction', async () => {
    const server = app.getHttpServer();
    const actor = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_staff_support');
    const secondLoginToken = await tokenForNewStaffLogin(actor);
    const customer = await db.getRepository(Customer).save({ organizationId: customerA.id,
      name: 'HTTP contact', email: 'before@example.test', phone: '555-0101',
      notes: 'Private notes', defaultAddress: 'Private address' });
    const foreign = await db.getRepository(Customer).save({ organizationId: customerB.id,
      name: 'Foreign HTTP contact', email: 'foreign@example.test' });
    const start = await request(server).post('/api/staff/support-sessions')
      .auth(actor.token, { type: 'bearer' })
      .send({ organizationId: customerA.id, reason: 'Correcting customer contact for ticket SUP-102' })
      .expect(201);
    const base = `/api/staff/support-sessions/${start.body.id}/organizations/${customerA.id}/customers`;
    const path = `${base}/${customer.id}/contact`;
    await request(server).get(path).expect(401);
    await request(server).get(path).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(403);
    await request(server).get(path).auth(actor.token, { type: 'bearer' }).expect(403);
    await request(server).get(`${base}/${foreign.id}/contact`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(404);
    const read = await request(server).get(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(200);
    expect(read.headers['cache-control']).toBe('no-store');
    expect(read.body.customer).toMatchObject({ id: customer.id,
      email: 'before@example.test', phone: '555-0101' });
    expect(read.body.customer).not.toHaveProperty('notes');
    expect(read.body.customer).not.toHaveProperty('defaultAddress');
    const patchBody = { expectedEmail: 'before@example.test', expectedPhone: '555-0101',
      email: 'after@example.test', phone: null };
    await request(server).patch(path).auth(secondLoginToken, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send(patchBody).expect(403);
    await request(server).patch(path.replace(customerA.id, customerB.id))
      .auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send(patchBody).expect(403);
    await request(server).patch(`${base}/${foreign.id}/contact`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ ...patchBody, expectedEmail: foreign.email, expectedPhone: null }).expect(404);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send({ ...patchBody, email: 'not-an-email' }).expect(400);
    const changed = await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send(patchBody).expect(200);
    expect(changed.headers['cache-control']).toBe('no-store');
    expect(changed.body.customer).toMatchObject({ id: customer.id,
      email: 'after@example.test', phone: null });
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken)
      .send(patchBody).expect(409);
    settings.TROVAN_SUPPORT_WRITES_ENABLED = 'false';
    try {
      await request(server).patch(path).auth(actor.token, { type: 'bearer' })
        .set('x-trovan-support-capability', start.body.capabilityToken)
        .send({ ...patchBody, expectedEmail: 'after@example.test', expectedPhone: null,
          email: 'disabled@example.test' }).expect(403);
    } finally { settings.TROVAN_SUPPORT_WRITES_ENABLED = 'true'; }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Customer).findOneByOrFail({ id: customer.id }))
        .toMatchObject({ email: 'after@example.test', phone: null,
          notes: 'Private notes', defaultAddress: 'Private address' });
      const audit = await fresh.getRepository(Log).findOneByOrFail({ entityId: customer.id,
        action: 'support_customer.correct_contact' });
      expect(audit).toMatchObject({ organizationId: customerA.id, actorId: actor.user.id,
        newValue: { supportSessionId: start.body.id, targetOrganizationId: customerA.id } });
      expect(JSON.stringify(audit)).not.toContain('before@example.test');
      expect(JSON.stringify(audit)).not.toContain('after@example.test');
    } finally { await fresh.destroy(); }
    await db.getRepository(Session).update({ id: actor.session.id }, { revokedAt: new Date() });
    await request(server).get(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', start.body.capabilityToken).expect(401);
  });

  it('acknowledges only a linked open target exception via the staff HTTP boundary and fresh readback', async () => {
    const server = app.getHttpServer();
    const actor = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_staff_support');
    const secondLoginToken = await tokenForNewStaffLogin(actor);
    const route = await db.getRepository(Route).save({ organizationId: customerA.id, jobIds: [], jobCount: 0 });
    const own = await db.getRepository(DispatchException).save({ organizationId: customerA.id,
      routeId: route.id, code: 'STOP_FAILED', message: 'PRIVATE CUSTOMER NOTE', status: 'OPEN' });
    const foreign = await db.getRepository(DispatchException).save({ organizationId: customerB.id,
      routeId: route.id, code: 'STOP_FAILED', message: 'Foreign', status: 'OPEN' });
    const started = await request(server).post('/api/staff/support-sessions')
      .auth(actor.token, { type: 'bearer' })
      .send({ organizationId: customerA.id, reason: 'Investigating route exception SUP-103' }).expect(201);
    const path = `/api/staff/support-sessions/${started.body.id}/organizations/${customerA.id}/exceptions/${own.id}/acknowledge`;
    const capability = started.body.capabilityToken;
    await request(server).patch(path).send({ expectedRevision: own.revision }).expect(401);
    await request(server).patch(path).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: own.revision }).expect(403);
    await request(server).patch(path).auth(secondLoginToken, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: own.revision }).expect(403);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .send({ expectedRevision: own.revision }).expect(403);
    await request(server).patch(path.replace(customerA.id, customerB.id))
      .auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: own.revision }).expect(403);
    await request(server).patch(path.replace(own.id, foreign.id)).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: foreign.revision }).expect(404);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: 0 }).expect(400);
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: own.revision + 1 }).expect(409);
    const changed = await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: own.revision }).expect(200);
    expect(changed.headers['cache-control']).toBe('no-store');
    expect(changed.body.exception).toMatchObject({ id: own.id, routeId: route.id,
      status: 'ACKNOWLEDGED', revision: own.revision + 1 });
    expect(JSON.stringify(changed.body)).not.toContain('PRIVATE CUSTOMER NOTE');
    await request(server).patch(path).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', capability).send({ expectedRevision: own.revision }).expect(409);
    settings.TROVAN_SUPPORT_WRITES_ENABLED = 'false';
    try {
      await request(server).patch(path).auth(actor.token, { type: 'bearer' })
        .set('x-trovan-support-capability', capability).send({ expectedRevision: own.revision + 1 }).expect(403);
    } finally { settings.TROVAN_SUPPORT_WRITES_ENABLED = 'true'; }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: own.id }))
        .toMatchObject({ status: 'ACKNOWLEDGED', acknowledgedByUserId: actor.user.id,
          revision: own.revision + 1 });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: own.id,
        action: 'support_exception.acknowledge' })).toMatchObject({ organizationId: customerA.id,
          actorId: actor.user.id, previousValue: { status: 'OPEN', revision: own.revision },
          newValue: { status: 'ACKNOWLEDGED', revision: own.revision + 1,
            supportSessionId: started.body.id } });
    } finally { await fresh.destroy(); }
  });

  it('requires a real staff JWT for manual service access and persists the audited transition', async () => {
    const server = app.getHttpServer();
    const target = await db.getRepository(Organization).save({ name: 'Synthetic access target', slug: randomUUID() });
    const owner = await identity(target.id, 'user_synthetic_access_owner');
    const unapprovedInternalUser = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_unapproved_internal');
    const staffSession = await db.getRepository(Session).save({ userId: staff.user.id,
      organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID, email: staff.user.email,
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    const staffToken = signer.sign({ sub: staff.user.id, email: staff.user.email,
      sid: staffSession.id, organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      roles: ['OWNER'], authProvider: 'workos', authAudience: 'staff' }, { expiresIn: '1h' });
    const path = `/api/staff/organizations/${target.id}/service-access`;
    const suspend = { status: 'suspended', reason: 'Synthetic owner-requested service pause', expectedVersion: 0 };

    await request(server).patch(path).send(suspend).expect(401);
    await request(server).patch(path).set('x-test-identity', 'staff').send(suspend).expect(401);
    await request(server).patch(path).auth(owner.token, { type: 'bearer' }).send(suspend).expect(403);
    await request(server).patch(path).auth(unapprovedInternalUser.token, { type: 'bearer' })
      .send(suspend).expect(403);
    expect(await db.getRepository(Access).findOneBy({ organizationId: target.id })).toBeNull();

    const changed = await request(server).patch(path).auth(staffToken, { type: 'bearer' })
      .send(suspend).expect('Cache-Control', 'no-store').expect(200);
    expect(changed.body).toMatchObject({ organizationId: target.id, status: 'suspended', version: 1,
      unchanged: false });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Access).findOneByOrFail({ organizationId: target.id }))
        .toMatchObject({ status: 'suspended', version: 1, changedByUserId: staff.user.id });
      expect((await fresh.getRepository(Session).findOneByOrFail({ id: owner.session.id })).revokedAt)
        .toBeInstanceOf(Date);
      expect(await fresh.getRepository(Log).findOneByOrFail({ organizationId: target.id,
        action: 'service.suspend' })).toMatchObject({ actorId: staff.user.id,
          previousValue: { status: 'active', version: 0 },
          newValue: { status: 'suspended', version: 1, reason: suspend.reason } });
    } finally { await fresh.destroy(); }
    await request(server).patch(path).auth(owner.token, { type: 'bearer' }).send(suspend).expect(401);
    await request(server).patch(path).auth(staffToken, { type: 'bearer' })
      .send(suspend).expect(409);
    expect(await db.getRepository(Log).countBy({ organizationId: target.id,
      action: 'service.suspend' })).toBe(1);

    const resumed = await request(server).patch(path).auth(staffToken, { type: 'bearer' })
      .send({ status: 'active', reason: 'Synthetic owner-requested service resume', expectedVersion: 1 })
      .expect(200);
    expect(resumed.body).toMatchObject({ organizationId: target.id, status: 'active', version: 2 });
    const afterResume = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await afterResume.getRepository(Access).findOneByOrFail({ organizationId: target.id }))
        .toMatchObject({ status: 'active', version: 2, changedByUserId: staff.user.id });
      expect((await afterResume.getRepository(Session).findOneByOrFail({ id: owner.session.id })).revokedAt)
        .toBeInstanceOf(Date);
      expect(await afterResume.getRepository(Log).findOneByOrFail({ organizationId: target.id,
        action: 'service.reactivate' })).toMatchObject({ actorId: staff.user.id,
          previousValue: { status: 'suspended', version: 1 },
          newValue: { status: 'active', version: 2, reason: 'Synthetic owner-requested service resume' } });
    } finally { await afterResume.destroy(); }
  });

  it('isolates signed-order revenue behind real staff and finance identity with no-store readback', async () => {
    const server = app.getHttpServer();
    const staffLogin = await db.getRepository(Session).save({ userId: staff.user.id,
      organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID, email: staff.user.email,
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    const staffToken = signer.sign({ sub: staff.user.id, email: staff.user.email,
      sid: staffLogin.id, organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      roles: ['OWNER'], authProvider: 'workos', authAudience: 'staff' }, { expiresIn: '1h' });
    const unapproved = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_unapproved_finance');
    const path = `/api/staff/revenue/organizations/${customerB.id}/pilot-terms`;
    const readPath = `${path}/latest`;
    const terms = { kind: 'contract', effectiveAt: new Date(Date.now() - 60_000).toISOString(),
      documentReference: 'Signed pilot order HTTP-1', documentSha256: 'b'.repeat(64),
      monthlyBaseCents: 39_900, recurringDiscountCents: 0, expectedPreviousEventId: null };
    await request(server).post(path).send(terms).expect(401);
    await request(server).get(readPath).expect(401);
    await request(server).post(path).auth(customerOwner.token, { type: 'bearer' }).send(terms).expect(403);
    await request(server).get(readPath).auth(customerOwner.token, { type: 'bearer' }).expect(403);
    const operatorAllowlist = settings.TROVAN_OPERATOR_WORKOS_USER_IDS;
    settings.TROVAN_OPERATOR_WORKOS_USER_IDS += ',user_unapproved_finance';
    try {
      // An otherwise approved staff operator still needs explicit finance approval.
      await request(server).post(path).auth(unapproved.token, { type: 'bearer' }).send(terms).expect(403);
      await request(server).get(readPath).auth(unapproved.token, { type: 'bearer' }).expect(403);
    } finally { settings.TROVAN_OPERATOR_WORKOS_USER_IDS = operatorAllowlist; }
    await request(server).get('/api/staff/revenue/overview')
      .auth(customerOwner.token, { type: 'bearer' }).expect(403);
    settings.TROVAN_REVENUE_TERMS_ENABLED = 'false';
    try {
      await request(server).post(path).auth(staffToken, { type: 'bearer' }).send(terms).expect(503);
      await request(server).get(readPath).auth(staffToken, { type: 'bearer' }).expect(503);
      await request(server).get('/api/staff/revenue/overview')
        .auth(staffToken, { type: 'bearer' }).expect(503);
    } finally { settings.TROVAN_REVENUE_TERMS_ENABLED = 'true'; }
    const empty = await request(server).get(readPath).auth(staffToken, { type: 'bearer' })
      .expect('Cache-Control', 'no-store').expect(200);
    expect(empty.body).toMatchObject({ organizationId: customerB.id, currency: 'USD',
      latest: null, effective: null });
    const recorded = await request(server).post(path).auth(staffToken, { type: 'bearer' })
      .send(terms).expect('Cache-Control', 'no-store').expect(201);
    expect(recorded.body).toMatchObject({ organizationId: customerB.id,
      monthlyBaseCents: 39_900, approvedByUserId: staff.user.id });
    const future = { ...terms, effectiveAt: new Date(Date.now() + 86_400_000).toISOString(),
      documentReference: 'Signed pilot amendment HTTP-2', documentSha256: 'c'.repeat(64),
      monthlyBaseCents: 89_900, recurringDiscountCents: 1_001, expectedPreviousEventId: recorded.body.id };
    const scheduled = await request(server).post(path).auth(staffToken, { type: 'bearer' })
      .send(future).expect('Cache-Control', 'no-store').expect(201);
    const freshStaff = await tokenForNewStaffLogin(staff);
    const freshSid = signer.decode<{ sid: string }>(freshStaff).sid;
    expect(freshSid).not.toBe(staffLogin.id);
    const readback = await request(server).get(readPath).auth(freshStaff, { type: 'bearer' })
      .set('x-request-id', 'terms-fresh-login-audit').expect('Cache-Control', 'no-store').expect(200);
    expect(readback.body).toMatchObject({ organizationId: customerB.id, currency: 'USD',
      latest: { id: scheduled.body.id, effectiveAt: future.effectiveAt,
        documentReference: future.documentReference, documentSha256: future.documentSha256,
        monthlyBaseCents: 89_900, recurringDiscountCents: 1_001 },
      effective: { id: recorded.body.id, monthlyBaseCents: 39_900, recurringDiscountCents: 0 } });
    expect(Object.keys(readback.body.latest).sort()).toEqual([
      'documentReference', 'documentSha256', 'effectiveAt', 'id', 'kind', 'monthlyBaseCents', 'recurringDiscountCents',
    ]);
    const otherRead = await request(server).get(`/api/staff/revenue/organizations/${customerA.id}/pilot-terms/latest`)
      .auth(freshStaff, { type: 'bearer' }).expect(200);
    expect(otherRead.body).toMatchObject({ organizationId: customerA.id, latest: null, effective: null });
    const overview = await request(server).get('/api/staff/revenue/overview')
      .auth(freshStaff, { type: 'bearer' }).expect('Cache-Control', 'no-store').expect(200);
    expect(overview.body).toMatchObject({ currency: 'USD', contractedMrrCents: 39_900,
      contractedArrCents: 478_800, contractedCustomers: 1,
      collectedRecurring: { state: 'unavailable' } });
    await request(server).post(path).auth(staffToken, { type: 'bearer' }).send(terms).expect(409);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(ContractEvent).findOneByOrFail({ id: recorded.body.id }))
        .toMatchObject({ organizationId: customerB.id, approvedByUserId: staff.user.id });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: recorded.body.id,
        action: 'pilot_contract.record_terms' })).toMatchObject({ actorId: staff.user.id,
        organizationId: customerB.id, newValue: { actorSessionId: staffLogin.id } });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: scheduled.body.id,
        action: 'pilot_contract.read_organization' })).toMatchObject({ actorId: staff.user.id,
        organizationId: customerB.id, newValue: { actorSessionId: freshSid,
          latestEventId: scheduled.body.id, effectiveEventId: recorded.body.id } });
      expect(await fresh.getRepository(ContractEvent).countBy({ organizationId: customerB.id })).toBe(2);
    } finally { await fresh.destroy(); }
    await db.getRepository(Session).update({ id: staffLogin.id }, { revokedAt: new Date() });
    await request(server).get('/api/staff/revenue/overview')
      .auth(staffToken, { type: 'bearer' }).expect(401);
    await request(server).get(readPath).auth(staffToken, { type: 'bearer' }).expect(401);
  });

  it('records an evaluation only through a current allowlisted staff session and reads it back without cash claims', async () => {
    const server = app.getHttpServer();
    const approved = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_staff_support');
    const unapproved = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_unapproved_evaluation');
    const path = `/api/staff/revenue/organizations/${customerA.id}/evaluations`;
    const readPath = `${path}/latest`;
    const input = { kind: 'approved', effectiveAt: new Date(Date.now() - 60_000).toISOString(),
      scheduledEndAt: new Date(Date.now() + 86_400_000).toISOString(),
      approvalReference: 'Internal approval HTTP-EVAL-1',
      reason: 'A named operator approved this bounded synthetic evaluation.',
      expectedPreviousEventId: null };
    await request(server).post(path).send(input).expect(401);
    await request(server).get(readPath).expect(401);
    await request(server).post(path).auth(customerOwner.token, { type: 'bearer' }).send(input).expect(403);
    await request(server).get(readPath).auth(customerOwner.token, { type: 'bearer' }).expect(403);
    await request(server).post(path).auth(unapproved.token, { type: 'bearer' }).send(input).expect(403);
    await request(server).get(readPath).auth(unapproved.token, { type: 'bearer' }).expect(403);
    settings.TROVAN_EVALUATION_APPROVER_WORKOS_USER_IDS = '';
    try {
      await request(server).post(path).auth(approved.token, { type: 'bearer' }).send(input).expect(403);
    } finally { settings.TROVAN_EVALUATION_APPROVER_WORKOS_USER_IDS = 'user_synthetic_staff_support'; }
    settings.TROVAN_APPROVED_EVALUATIONS_ENABLED = 'false';
    try {
      await request(server).post(path).auth(approved.token, { type: 'bearer' }).send(input).expect(503);
      await request(server).get(readPath).auth(approved.token, { type: 'bearer' }).expect(503);
      const disabledOverview = await request(server).get('/api/staff/revenue/overview')
        .auth(approved.token, { type: 'bearer' }).expect(200);
      expect(disabledOverview.body.approvedEvaluations).toMatchObject({ state: 'unavailable' });
    } finally { settings.TROVAN_APPROVED_EVALUATIONS_ENABLED = 'true'; }
    await request(server).post(path).auth(approved.token, { type: 'bearer' })
      .send({ ...input, scheduledEndAt: input.effectiveAt }).expect(400);
    const recorded = await request(server).post(path).auth(approved.token, { type: 'bearer' })
      .send(input).expect('Cache-Control', 'no-store').expect(201);
    expect(recorded.body).toMatchObject({ organizationId: customerA.id,
      kind: 'approved', approvedByUserId: approved.user.id });
    const readback = await request(server).get(readPath).auth(approved.token, { type: 'bearer' })
      .expect('Cache-Control', 'no-store').expect(200);
    expect(readback.body).toMatchObject({ organizationId: customerA.id, state: 'active',
      latest: { id: recorded.body.id, kind: 'approved', approvalReference: input.approvalReference } });
    expect(JSON.stringify(readback.body)).not.toContain(customerB.id);
    const overview = await request(server).get('/api/staff/revenue/overview')
      .auth(approved.token, { type: 'bearer' }).expect('Cache-Control', 'no-store').expect(200);
    expect(overview.body).toMatchObject({ approvedEvaluations: { state: 'available', activeCount: 1 },
      collectedRecurring: { state: 'unavailable' } });
    await request(server).post(path).auth(approved.token, { type: 'bearer' }).send(input).expect(409);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(EvaluationEvent).findOneByOrFail({ id: recorded.body.id }))
        .toMatchObject({ organizationId: customerA.id, approvedByUserId: approved.user.id });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: recorded.body.id,
        action: 'pilot_evaluation.record' })).toMatchObject({ actorId: approved.user.id,
        organizationId: customerA.id });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: recorded.body.id,
        action: 'pilot_evaluation.read_organization' })).toMatchObject({ actorId: approved.user.id,
        organizationId: customerA.id });
    } finally { await fresh.destroy(); }
    await db.getRepository(Session).update({ id: approved.session.id }, { revokedAt: new Date() });
    await request(server).get(readPath).auth(approved.token, { type: 'bearer' }).expect(401);
    await request(server).post(path).auth(approved.token, { type: 'bearer' }).send({
      ...input, kind: 'ended', scheduledEndAt: null, expectedPreviousEventId: recorded.body.id,
    }).expect(401);
  });

  it('requires an originating staff capability for initial route assignment and confirms it from a fresh connection', async () => {
    const server = app.getHttpServer();
    const actor = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'user_synthetic_staff_support');
    const vehicle = await db.getRepository(Vehicle).save({ organizationId: customerA.id,
      make: 'Synthetic', model: 'Van', year: 2026, licensePlate: `TEST-${randomUUID().slice(0, 8)}` });
    const driver = await db.getRepository(Driver).save({ organizationId: customerA.id,
      firstName: 'HTTP', lastName: 'Driver', email: `${randomUUID()}@example.test`, phone: '555-0103',
      licenseNumber: `TEST-${randomUUID()}`, licenseExpiryDate: new Date('2031-01-01') });
    const route = await db.getRepository(Route).save({ organizationId: customerA.id,
      vehicleId: vehicle.id, jobIds: [], jobCount: 0, routeData: {
        data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
        planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
      } });
    const started = await request(server).post('/api/staff/support-sessions')
      .auth(actor.token, { type: 'bearer' })
      .send({ organizationId: customerA.id, reason: 'Assign initial route driver for support ticket' })
      .expect(201);
    const base = `/api/staff/support-sessions/${started.body.id}/organizations/${customerA.id}/routes/${route.id}`;
    const input = { driverId: driver.id, expectedUpdatedAt: route.updatedAt.toISOString() };
    await request(server).patch(`${base}/driver`).send(input).expect(401);
    await request(server).patch(`${base}/driver`).auth(customerOwner.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken).send(input).expect(403);
    await request(server).patch(`${base}/driver`).auth(actor.token, { type: 'bearer' })
      .send(input).expect(403);
    await request(server).patch(`/api/staff/support-sessions/${started.body.id}/organizations/${customerB.id}/routes/${route.id}/driver`)
      .auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken).send(input).expect(403);
    const secondStaffLogin = await db.getRepository(Session).save({ userId: actor.user.id,
      organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID, email: actor.user.email,
      authProvider: 'workos', providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    const secondToken = signer.sign({ sub: actor.user.id, email: actor.user.email,
      sid: secondStaffLogin.id, organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      roles: ['OWNER'], authProvider: 'workos', authAudience: 'staff' }, { expiresIn: '1h' });
    await request(server).patch(`${base}/driver`).auth(secondToken, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken).send(input).expect(403);
    await request(server).patch(`${base}/driver`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken)
      .send({ ...input, driverId: 'not-a-uuid' }).expect(400);
    await request(server).patch(`${base}/driver`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken)
      .send({ ...input, expectedUpdatedAt: new Date(0).toISOString() }).expect(409);
    settings.TROVAN_SUPPORT_WRITES_ENABLED = 'false';
    try {
      await request(server).patch(`${base}/driver`).auth(actor.token, { type: 'bearer' })
        .set('x-trovan-support-capability', started.body.capabilityToken)
        .send(input).expect(403);
    } finally { settings.TROVAN_SUPPORT_WRITES_ENABLED = 'true'; }
    const assigned = await request(server).patch(`${base}/driver`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken)
      .send(input).expect('Cache-Control', 'no-store').expect(200);
    expect(assigned.body.route).toMatchObject({ id: route.id, driverId: driver.id,
      vehicleId: vehicle.id, status: 'assigned' });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: route.id }))
        .toMatchObject({ organizationId: customerA.id, driverId: driver.id, status: 'assigned' });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: route.id,
        action: 'support_route.assign_initial_driver' }))
        .toMatchObject({ actorId: actor.user.id, organizationId: customerA.id,
          newValue: { supportSessionId: started.body.id, driverId: driver.id } });
    } finally { await fresh.destroy(); }
    const readback = await request(server).get(base).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken)
      .expect('Cache-Control', 'no-store').expect(200);
    expect(readback.body.route).toMatchObject({ id: route.id, driverId: driver.id,
      updatedAt: assigned.body.route.updatedAt });
    await request(server).patch(`${base}/driver`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken)
      .send({ ...input, expectedUpdatedAt: assigned.body.route.updatedAt }).expect(409);
    await db.getRepository(Session).update({ id: actor.session.id }, { revokedAt: new Date() });
    await request(server).patch(`${base}/driver`).auth(actor.token, { type: 'bearer' })
      .set('x-trovan-support-capability', started.body.capabilityToken)
      .send({ ...input, expectedUpdatedAt: assigned.body.route.updatedAt }).expect(401);
  });

  it('stops every scoped correction after customer suspension or capability expiry', async () => {
    const f = await scopedWriteFixture('Investigate suspension and expiry denial for support ticket SUP-106');
    await db.getRepository(Access).save({ organizationId: customerA.id, status: 'suspended',
      version: 1, reason: 'Synthetic support boundary suspension', changedByUserId: f.actor.user.id });
    for (const write of f.writes) {
      await request(app.getHttpServer()).patch(write.path).auth(f.actor.token, { type: 'bearer' })
        .set('x-trovan-support-capability', f.started.body.capabilityToken)
        .send(write.body).expect(403);
    }
    await db.getRepository(Access).save({ organizationId: customerA.id, status: 'active',
      version: 2, reason: 'Synthetic support boundary reactivation', changedByUserId: f.actor.user.id });
    const expired = await scopedWriteFixture('Investigate expired scoped corrections for support ticket SUP-107');
    await db.getRepository(Support).update({ id: expired.started.body.id }, {
      expiresAt: new Date(Date.now() - 1000),
    });
    for (const write of expired.writes) {
      await request(app.getHttpServer()).patch(write.path).auth(expired.actor.token, { type: 'bearer' })
        .set('x-trovan-support-capability', expired.started.body.capabilityToken)
        .send(write.body).expect(403);
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      for (const entry of [f, expired]) {
        expect(await fresh.getRepository(Customer).findOneByOrFail({ id: entry.customer.id }))
          .toMatchObject({ email: 'before@example.test', phone: '555-0130' });
        expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: entry.exception.id }))
          .toMatchObject({ status: 'OPEN', revision: entry.exception.revision });
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: entry.route.id }))
          .toMatchObject({ driverId: null, status: 'planned' });
      }
    } finally { await fresh.destroy(); }
  });

  it('rolls back all three scoped corrections when their durable audit cannot commit', async () => {
    const f = await scopedWriteFixture('Prove audited support corrections roll back for ticket SUP-108');
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_scoped_write_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action IN ('support_customer.correct_contact', 'support_exception.acknowledge',
        'support_route.assign_initial_driver') THEN
        RAISE EXCEPTION 'synthetic scoped support audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_scoped_write_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_scoped_write_audit()`);
    try {
      for (const write of f.writes) {
        await request(app.getHttpServer()).patch(write.path).auth(f.actor.token, { type: 'bearer' })
          .set('x-trovan-support-capability', f.started.body.capabilityToken)
          .send(write.body).expect(500);
      }
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Customer).findOneByOrFail({ id: f.customer.id }))
          .toMatchObject({ email: 'before@example.test', phone: '555-0130' });
        expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: f.exception.id }))
          .toMatchObject({ status: 'OPEN', revision: f.exception.revision });
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
          .toMatchObject({ driverId: null, status: 'planned', updatedAt: f.route.updatedAt });
        expect(await fresh.getRepository(Driver).findOneByOrFail({ id: f.driver.id }))
          .toMatchObject({ status: f.driver.status, currentVehicleId: f.driver.currentVehicleId });
        expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.vehicle.id }))
          .toMatchObject({ status: f.vehicle.status });
        for (const [action, entityId] of [
          ['support_customer.correct_contact', f.customer.id],
          ['support_exception.acknowledge', f.exception.id],
          ['support_route.assign_initial_driver', f.route.id],
        ]) {
          expect(await fresh.getRepository(Log).countBy({ organizationId: customerA.id,
            action, entityId })).toBe(0);
        }
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`DROP TRIGGER reject_scoped_write_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_scoped_write_audit()`);
    }
  });
});
