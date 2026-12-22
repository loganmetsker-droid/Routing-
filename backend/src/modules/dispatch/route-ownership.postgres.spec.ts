import { randomUUID } from 'node:crypto';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { of, Subject } from 'rxjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Dispatch route ownership with PostgreSQL and authenticated HTTP', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_route_ownership';
  const secret = 'synthetic-route-ownership-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  const audit = { record: vi.fn() };
  const optimizerPost = vi.fn(() => { throw new Error('Synthetic optimizer unavailable'); });
  let db: DataSource; let app: INestApplication; let entities: any[];
  let Route: any; let Vehicle: any; let Driver: any; let Shift: any; let Job: any; let Customer: any;
  let Version: any; let Event: any; let Reroute: any; let Stop: any; let StopOutcome: any; let Proof: any;
  let SourceStop: any;
  let Session: any; let User: any; let Membership: any; let DispatchService: any;
  let Organization: any; let Access: any; let optimizationJobs: any;
  const verifiedRouteData = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };
  const config = { get: (key: string, fallback?: unknown) => {
    if (key === 'JWT_SECRET') return secret;
    if (key === 'ROUTING_SERVICE_URL') return 'http://127.0.0.1:1';
    if (key === 'DISPATCH_EVENT_RETENTION_DAYS') return '0';
    return fallback;
  } };
  function service(connection = db) {
    const repo = (entity: any) => connection.getRepository(entity);
    const presentation = new (compiled('modules/dispatch/services/dispatch-presentation.service.js').DispatchPresentationService)();
    const events = new (compiled('modules/dispatch/services/dispatch-events.service.js').DispatchEventsService)(repo(Event), config);
    const versions = new (compiled('modules/dispatch/services/route-versioning.service.js').RouteVersioningService)(repo(Route), repo(Version), events, presentation);
    const optimizer = new (compiled('modules/dispatch/services/dispatch-optimizer-state.service.js').DispatchOptimizerStateService)(repo(Event), events);
    return new DispatchService(repo(Route), repo(Vehicle), repo(Driver), repo(Job), repo(Reroute), repo(Event), repo(Version),
      { post: optimizerPost }, config,
      { emitRouteUpdated: vi.fn(), emitRouteStarted: vi.fn(), emitRouteCompleted: vi.fn(), emitRouteCancelled: vi.fn() }, optimizationJobs, events, presentation, versions, optimizer, repo(Stop));
  }

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Version = compiled('modules/dispatch/entities/route-version.entity.js').RouteVersion;
    Event = compiled('modules/dispatch/entities/dispatch-event.entity.js').DispatchEvent;
    Reroute = compiled('modules/dispatch/entities/reroute-request.entity.js').RerouteRequest;
    Stop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    SourceStop = compiled('modules/jobs/entities/job-stop.entity.js').JobStop;
    StopOutcome = compiled('modules/dispatch/entities/stop-event.entity.js').StopEvent;
    Proof = compiled('modules/dispatch/entities/proof-artifact.entity.js').ProofArtifact;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    DispatchService = compiled('modules/dispatch/dispatch.service.js').DispatchService;
    optimizationJobs = new (compiled('modules/dispatch/services/optimization-job-lifecycle.service.js').OptimizationJobLifecycleService)();
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    entities = [Route, Vehicle, Driver, Shift, Job, Customer, Version, Event, Reroute, Stop, SourceStop,
      StopOutcome, Proof, User, Session, Membership, Organization, Access];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_route_ownership');
    await db.synchronize();
    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const RolesGuard = compiled('common/guards/roles.guard.js').RolesGuard;
    const module = await Test.createTestingModule({ controllers: [compiled('modules/dispatch/dispatch.controller.js').DispatchController],
      providers: [
        { provide: DispatchService, useValue: service() },
        { provide: compiled('modules/dispatch/dispatch.worker.js').DispatchWorker, useValue: {} },
        { provide: compiled('common/audit/audit.service.js').AuditService, useValue: audit },
        { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new RolesGuard(reflector), inject: [Reflector] },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  async function fixture() {
    const own = { organizationId: randomUUID(), roles: ['DISPATCHER'] };
    const foreign = { organizationId: randomUUID(), roles: ['DISPATCHER'] };
    await db.getRepository(Organization).save([
      { id: own.organizationId, name: 'Synthetic own', slug: `own-${own.organizationId}` },
      { id: foreign.organizationId, name: 'Synthetic foreign', slug: `foreign-${foreign.organizationId}` },
    ]);
    const vehicle = (organizationId: string | null, model: string) => db.getRepository(Vehicle).save({
      organizationId, make: 'Synthetic', model, year: 2026, licensePlate: randomUUID().slice(0, 18),
      currentLocation: { lat: 1, lng: 2 },
    });
    const first = await vehicle(own.organizationId, 'Owned first');
    const second = await vehicle(own.organizationId, 'Owned replacement');
    const other = await vehicle(foreign.organizationId, 'FOREIGN PRIVATE VEHICLE');
    const driver = (organizationId: string) => db.getRepository(Driver).save({ organizationId,
      firstName: 'Synthetic', lastName: 'Driver', email: `${randomUUID()}@example.test`, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01') });
    const ownDriver = await driver(own.organizationId); const otherDriver = await driver(foreign.organizationId);
    const job = (organizationId: string) => db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), organizationId), customerName: 'Synthetic customer',
      pickupAddress: '', deliveryAddress: 'Synthetic delivery',
      deliveryLocation: { lat: 3, lng: 4 },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'), timeWindowEnd: new Date('2030-01-01T12:00:00Z') });
    const ownJob = await job(own.organizationId); const otherJob = await job(foreign.organizationId);
    const route = await db.getRepository(Route).save({ organizationId: own.organizationId, vehicleId: first.id,
      jobIds: [ownJob.id], jobCount: 1, notes: 'Original route',
      routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs([ownJob.id], own.organizationId) } });
    return { own, foreign, first, second, other, ownDriver, otherDriver, ownJob, otherJob, route };
  }
  async function recordTerminalStop(
    f: Awaited<ReturnType<typeof fixture>>,
    status: 'SERVICED' | 'FAILED' | 'RESCHEDULED' | 'SKIPPED' = 'SERVICED',
    proofRequired = false,
  ) {
    const stop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId,
      routeId: f.route.id, jobId: f.ownJob.id, jobStopId: randomUUID(), stopSequence: 1,
      status, actualDeparture: new Date(), proofRequired });
    await db.getRepository(StopOutcome).save({ organizationId: f.own.organizationId,
      routeRunStopId: stop.id, eventType: status, payload: {} });
    return stop;
  }
  async function identity(organizationId: string, role = 'DISPATCHER') {
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`, displayName: 'Synthetic user', isActive: true });
    await db.getRepository(Membership).save({ userId: user.id, organizationId, role, roles: [role] });
    return { user, organizationId, role };
  }
  async function session(principal: Awaited<ReturnType<typeof identity>>) {
    const saved = await db.getRepository(Session).save({ userId: principal.user.id, email: principal.user.email,
      organizationId: principal.organizationId, roles: [principal.role] });
    return signer.sign({ sub: principal.user.id, email: principal.user.email, sid: saved.id,
      organizationId: principal.organizationId, roles: [principal.role] }, { expiresIn: '1h' });
  }

  it('returns only the signed tenant viewer optimizer jobs over HTTP', async () => {
    const f = await fixture();
    const viewer = await identity(f.own.organizationId, 'VIEWER');
    const token = await session(viewer);
    const own = optimizationJobs.create({ organizationId: f.own.organizationId,
      kind: 'global-route', jobIds: [f.ownJob.id] });
    const foreign = optimizationJobs.create({ organizationId: f.foreign.organizationId,
      kind: 'global-route', jobIds: [f.otherJob.id] });
    optimizationJobs.create({ kind: 'global-route', jobIds: ['unscoped-job'] });

    const response = await request(app.getHttpServer())
      .get('/api/dispatch/optimizer/jobs?limit=1')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(response.body.jobs.map((job: { id: string }) => job.id)).toEqual([own.id]);

    const foreignViewer = await identity(f.foreign.organizationId, 'VIEWER');
    const foreignToken = await session(foreignViewer);
    const foreignResponse = await request(app.getHttpServer())
      .get('/api/dispatch/optimizer/jobs?limit=1')
      .set('Authorization', `Bearer ${foreignToken}`)
      .expect(200);
    expect(foreignResponse.body.jobs.map((job: { id: string }) => job.id)).toEqual([foreign.id]);
  });

  it.each([
    ['complete', 'in_progress', 'in_progress', 'in_route'],
    ['cancel', 'assigned', 'assigned', 'in_route'],
  ] as const)('denies legacy %s after service suspension without changing route, job, or vehicle', async (
    action, initialRouteStatus, initialJobStatus, initialVehicleStatus,
  ) => {
    const f = await fixture();
    await db.getRepository(Route).update({ id: f.route.id }, { status: initialRouteStatus });
    await db.getRepository(Job).update({ id: f.ownJob.id }, {
      status: initialJobStatus, assignedRouteId: f.route.id,
    });
    await db.getRepository(Vehicle).update({ id: f.first.id }, { status: initialVehicleStatus });
    await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended', version: 1 });
    const routeAction = action === 'complete'
      ? service().completeRoute(f.route.id, f.own)
      : service().cancelRoute(f.route.id, f.own);
    await expect(routeAction).rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: initialRouteStatus });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ status: initialJobStatus, assignedRouteId: f.route.id });
      expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
        .toMatchObject({ status: initialVehicleStatus });
    } finally { await fresh.destroy(); }
  });

  it.each(['complete', 'cancel'] as const)(
    'makes legacy %s wait for a suspension already holding the organization lock', async (action) => {
      const f = await fixture();
      await db.getRepository(Route).update({ id: f.route.id }, { status: 'in_progress' });
      await db.getRepository(Job).update({ id: f.ownJob.id }, {
        status: 'in_progress', assignedRouteId: f.route.id,
      });
      await db.getRepository(Vehicle).update({ id: f.first.id }, { status: 'in_route' });
      const writer = db.createQueryRunner();
      await writer.connect();
      await writer.startTransaction();
      try {
        await writer.manager.getRepository(Organization).findOne({
          where: { id: f.own.organizationId }, lock: { mode: 'pessimistic_write' },
        });
        const actionPromise = action === 'complete'
          ? service().completeRoute(f.route.id, f.own)
          : service().cancelRoute(f.route.id, f.own);
        expect(await Promise.race([
          actionPromise.then(() => 'settled', () => 'settled'),
          new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
        ])).toBe('waiting');
        await writer.manager.getRepository(Access).save({
          organizationId: f.own.organizationId, status: 'suspended', version: 1,
        });
        await writer.commitTransaction();
        await expect(actionPromise).rejects.toThrow('Customer service is unavailable');
        const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
        try {
          expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
            .toMatchObject({ status: 'in_progress' });
          expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
            .toMatchObject({ status: 'in_progress', assignedRouteId: f.route.id });
          expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
            .toMatchObject({ status: 'in_route' });
        } finally { await fresh.destroy(); }
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        await writer.release();
      }
    },
  );

  it.each(['complete', 'cancel'] as const)(
    'atomically persists active legacy %s route, job, and vehicle state', async (action) => {
      const f = await fixture();
      await db.getRepository(Route).update({ id: f.route.id }, { status: 'in_progress' });
      await db.getRepository(Job).update({ id: f.ownJob.id }, {
        status: 'in_progress', assignedRouteId: f.route.id,
      });
      await db.getRepository(Vehicle).update({ id: f.first.id }, { status: 'in_route' });
      if (action === 'complete') await recordTerminalStop(f);
      const updated = action === 'complete'
        ? await service().completeRoute(f.route.id, f.own)
        : await service().cancelRoute(f.route.id, f.own);
      expect(updated.status).toBe(action === 'complete' ? 'completed' : 'cancelled');
      expect(updated.vehicle).toMatchObject({ id: f.first.id, status: 'available' });
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
          .toMatchObject({ status: action === 'complete' ? 'completed' : 'cancelled' });
        expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
          .toMatchObject(action === 'complete'
            ? { status: 'completed', assignedRouteId: f.route.id, completedAt: expect.any(Date) }
            : { status: 'pending', assignedRouteId: null });
        expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
          .toMatchObject({ status: 'available' });
        expect(await fresh.getRepository(Event).countBy({
          routeId: f.route.id,
          eventType: action === 'complete' ? 'ROUTE_COMPLETED' : 'ROUTE_CANCELLED',
        })).toBe(1);
      } finally { await fresh.destroy(); }
    },
  );

  it('does not complete a legacy route with jobs but no recorded stop outcomes', async () => {
    const f = await fixture();
    await db.getRepository(Route).update(f.route.id, { status: 'in_progress' });
    await db.getRepository(Job).update(f.ownJob.id, {
      status: 'in_progress', assignedRouteId: f.route.id,
    });
    await db.getRepository(Vehicle).update(f.first.id, { status: 'in_route' });

    await expect(service().completeRoute(f.route.id, f.own))
      .rejects.toThrow('Route cannot be completed');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'in_progress', completedAt: null });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ status: 'in_progress', assignedRouteId: f.route.id, completedAt: null });
      expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
        .toMatchObject({ status: 'in_route' });
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id, eventType: 'ROUTE_COMPLETED' }))
        .toBe(0);
    } finally { await fresh.destroy(); }
  });

  it.each(['FAILED', 'RESCHEDULED', 'SKIPPED'] as const)(
    'completes the route but keeps a %s job open for follow-up', async (status) => {
      const f = await fixture();
      await db.getRepository(Route).update(f.route.id, { status: 'in_progress' });
      await db.getRepository(Job).update(f.ownJob.id, {
        status: 'in_progress', assignedRouteId: f.route.id,
      });
      await db.getRepository(Vehicle).update(f.first.id, { status: 'in_route' });
      await recordTerminalStop(f, status);

      await expect(service().completeRoute(f.route.id, f.own))
        .resolves.toMatchObject({ status: 'completed' });
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
          .toMatchObject({ status: 'completed', completedAt: expect.any(Date), jobIds: [], jobCount: 0 });
        expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
          .toMatchObject({ status: 'pending', assignedRouteId: null, completedAt: null });
        expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
          .toMatchObject({ status: 'available' });
        expect(await fresh.getRepository(Stop).findOneByOrFail({ routeId: f.route.id, jobId: f.ownJob.id }))
          .toMatchObject({ status });
      } finally { await fresh.destroy(); }
    },
  );

  it('completes serviced work while returning a non-serviced job for follow-up', async () => {
    const f = await fixture();
    const servicedJob = await db.getRepository(Job).save({
      organizationId: f.own.organizationId, customerName: 'Synthetic serviced customer',
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      deliveryLocation: { lat: 3, lng: 4 },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T12:00:00Z'),
      status: 'in_progress', assignedRouteId: f.route.id,
    });
    await db.getRepository(Route).update(f.route.id, {
      status: 'in_progress', jobIds: [f.ownJob.id, servicedJob.id], jobCount: 2,
    });
    await db.getRepository(Job).update(f.ownJob.id, {
      status: 'in_progress', assignedRouteId: f.route.id,
    });
    await recordTerminalStop(f, 'FAILED');
    const servicedStop = await db.getRepository(Stop).save({
      organizationId: f.own.organizationId, routeId: f.route.id,
      jobId: servicedJob.id, jobStopId: randomUUID(), stopSequence: 2,
      status: 'SERVICED', actualDeparture: new Date(), proofRequired: false,
    });
    await db.getRepository(StopOutcome).save({ organizationId: f.own.organizationId,
      routeRunStopId: servicedStop.id, eventType: 'SERVICED', payload: {} });

    await expect(service().completeRoute(f.route.id, f.own))
      .resolves.toMatchObject({ status: 'completed' });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'completed', jobIds: [servicedJob.id], jobCount: 1 });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: servicedJob.id }))
        .toMatchObject({ status: 'completed', completedAt: expect.any(Date) });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ status: 'pending', assignedRouteId: null, completedAt: null });
    } finally { await fresh.destroy(); }
  });

  it('completes remaining work after a reroute removed a job, without completing the removed job', async () => {
    const f = await fixture();
    const remainingJob = await db.getRepository(Job).save({
      organizationId: f.own.organizationId, customerName: 'Synthetic remaining customer',
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      deliveryLocation: { lat: 3, lng: 4 },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T12:00:00Z'),
      status: 'in_progress', assignedRouteId: f.route.id,
    });
    await db.getRepository(Route).update(f.route.id, {
      status: 'in_progress', jobIds: [remainingJob.id], jobCount: 1,
    });
    await db.getRepository(Job).update(f.ownJob.id, {
      status: 'pending', assignedRouteId: null,
    });
    await db.getRepository(Vehicle).update(f.first.id, { status: 'in_route' });
    await recordTerminalStop(f, 'SKIPPED');
    const remainingStop = await db.getRepository(Stop).save({
      organizationId: f.own.organizationId, routeId: f.route.id,
      jobId: remainingJob.id, jobStopId: randomUUID(), stopSequence: 2,
      status: 'SERVICED', actualDeparture: new Date(), proofRequired: false,
    });
    await db.getRepository(StopOutcome).save({ organizationId: f.own.organizationId,
      routeRunStopId: remainingStop.id, eventType: 'SERVICED', payload: {} });

    await expect(service().completeRoute(f.route.id, f.own)).resolves.toMatchObject({ status: 'completed' });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: remainingJob.id }))
        .toMatchObject({ status: 'completed', completedAt: expect.any(Date) });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ status: 'pending', assignedRouteId: null, completedAt: null });
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'completed', jobIds: [remainingJob.id] });
    } finally { await fresh.destroy(); }
  });

  it('rolls back vehicle and job completion when the final route write fails', async () => {
    const f = await fixture();
    await db.getRepository(Route).update({ id: f.route.id }, { status: 'in_progress' });
    await db.getRepository(Job).update({ id: f.ownJob.id }, {
      status: 'in_progress', assignedRouteId: f.route.id,
    });
    await db.getRepository(Vehicle).update({ id: f.first.id }, { status: 'in_route' });
    await recordTerminalStop(f);
    await db.query(`CREATE FUNCTION "${schema}".reject_synthetic_completion() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = '${f.route.id}'::uuid AND NEW.status = 'completed' THEN
          RAISE EXCEPTION 'synthetic route persistence failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_synthetic_completion BEFORE UPDATE ON "${schema}".routes
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_synthetic_completion()`);
    try {
      await expect(service().completeRoute(f.route.id, f.own))
        .rejects.toThrow('synthetic route persistence failure');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
          .toMatchObject({ status: 'in_progress', completedAt: null });
        expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
          .toMatchObject({ status: 'in_progress', assignedRouteId: f.route.id, completedAt: null });
        expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
          .toMatchObject({ status: 'in_route' });
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`DROP TRIGGER reject_synthetic_completion ON "${schema}".routes`);
      await db.query(`DROP FUNCTION "${schema}".reject_synthetic_completion()`);
    }
  });

  it('blocks queued route publication for a suspended organization before any route or job write', async () => {
    const f = await fixture();
    await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended' });
    const candidate = db.getRepository(Route).create({
      organizationId: f.own.organizationId, vehicleId: f.second.id,
      jobIds: [f.ownJob.id], jobCount: 1, routeData: verifiedRouteData,
    });
    const before = await db.getRepository(Route).countBy({ organizationId: f.own.organizationId });

    await expect((service() as any).persistOptimizedRoutes([candidate], f.own.organizationId, f.own))
      .rejects.toThrow('Customer service is unavailable');

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).countBy({ organizationId: f.own.organizationId })).toBe(before);
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ assignedRouteId: null, status: 'pending' });
      expect(await fresh.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('allows a fresh route publication after reactivation without reviving an earlier blocked attempt', async () => {
    const f = await fixture();
    const access = db.getRepository(Access);
    await access.save({ organizationId: f.own.organizationId, status: 'suspended', version: 1 });
    const candidate = db.getRepository(Route).create({
      organizationId: f.own.organizationId, vehicleId: f.second.id,
      jobIds: [f.ownJob.id], jobCount: 1, routeData: f.route.routeData,
    });
    await expect((service() as any).persistOptimizedRoutes([candidate], f.own.organizationId, f.own))
      .rejects.toThrow('Customer service is unavailable');
    expect(await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
      .toMatchObject({ status: 'pending', assignedRouteId: null });

    await access.update({ organizationId: f.own.organizationId }, { status: 'active', version: 2 });
    await expect((service() as any).persistOptimizedRoutes([candidate], f.own.organizationId, f.own))
      .rejects.toThrow('SIGNATURE_REVIEW_REQUIRED');
    const policy = { id: randomUUID(), delivery: true };
    await db.getRepository(Job).update(f.ownJob.id, { pickupAddress: '', signaturePolicy: policy });
    candidate.routeData = { ...candidate.routeData, solvedSignatureIds: { [f.ownJob.id]: policy.id },
      route: [{ job_id: f.ownJob.id, location: { latitude: 3, longitude: 5 },
        solvedAppointment: JSON.stringify([f.ownJob.timeWindowStart.getTime(), f.ownJob.timeWindowEnd.getTime(), 15]) }] };
    await expect((service() as any).persistOptimizedRoutes([candidate], f.own.organizationId, f.own))
      .rejects.toThrow('STOP_REOPTIMIZATION_REQUIRED');
    candidate.routeData.route[0].location.longitude = 4;
    await db.getRepository(Job).update(f.ownJob.id, { estimatedDuration: 60 });
    await expect((service() as any).persistOptimizedRoutes([candidate], f.own.organizationId, f.own))
      .rejects.toThrow('STOP_REOPTIMIZATION_REQUIRED');
    candidate.routeData.route[0].solvedAppointment =
      JSON.stringify([f.ownJob.timeWindowStart.getTime(), f.ownJob.timeWindowEnd.getTime(), 60]);
    const [published] = await (service() as any).persistOptimizedRoutes([candidate], f.own.organizationId, f.own);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: published.id }))
        .toMatchObject({ organizationId: f.own.organizationId, jobIds: [f.ownJob.id] });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ status: 'assigned', assignedRouteId: published.id });
      expect(await fresh.getRepository(Version).countBy({ routeId: published.id })).toBe(1);
      expect(await fresh.getRepository(Stop).findBy({ routeId: published.id }))
        .toEqual([expect.objectContaining({ jobId: f.ownJob.id, proofRequired: true })]);
    } finally { await fresh.destroy(); }
  });

  it('does not start a pre-existing route after its organization is suspended', async () => {
    const f = await fixture();
    await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended' });
    await expect(service().startRoute(f.route.id, f.own)).rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'planned', actualStart: null });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ status: 'pending', assignedRouteId: null });
      expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
        .toMatchObject({ status: 'available' });
    } finally { await fresh.destroy(); }
  });

  it.each(['driver','truck','shift','early','unknown duration','missing stop','handoff'] as const)(
    'checks %s on legacy start using the actual instant and preserves rejected state',async scenario=>{
      const f=await fixture(), routes=db.getRepository(Route);
      const time=(hm:string)=>new Date('2030-01-02T'+hm+':00Z');
      await routes.update(f.route.id,{driverId:f.ownDriver.id,plannedStart:time('08:00'),
        totalDurationMinutes:scenario==='unknown duration' ? null : 60});
      if(scenario!=='missing stop') await db.getRepository(Stop).save({organizationId:f.own.organizationId,routeId:f.route.id,
        jobId:f.ownJob.id,jobStopId:randomUUID(),stopSequence:1,status:'PENDING'});
      if(scenario==='shift' || scenario==='early') await db.getRepository(Shift).save({driverId:f.ownDriver.id,vehicleId:f.first.id,shiftDate:'2030-01-02',
        scheduledStart:time('08:00'),scheduledEnd:time('10:00'),status:'scheduled'});
      else if(scenario!=='missing stop' && scenario!=='unknown duration') await routes.save({organizationId:f.own.organizationId,status:'assigned',jobIds:[],
        driverId:scenario==='truck'?null:f.ownDriver.id,vehicleId:scenario==='driver'?f.second.id:f.first.id,
        plannedStart:time('10:00'),totalDurationMinutes:60});
      const before=await routes.findOneByOrFail({id:f.route.id});
      const now=time(scenario==='early'?'07:45':scenario==='handoff'?'09:00':'09:45');
      vi.useFakeTimers({toFake:['Date'],now});
      try {
        const op=service().startRoute(f.route.id,f.own);
        if(scenario==='handoff'){
          await expect(op).resolves.toMatchObject({status:'in_progress',actualStart:now,plannedStart:time('08:00')});
          expect((await routes.findOneByOrFail({id:f.route.id})).actualStart).toEqual(now);
          return;
        }
        if(scenario==='missing stop') await expect(op).rejects.toThrow('ROUTE_STOP_JOB_SET_CHANGED');
        else if (scenario==='unknown duration') await expect(op).rejects.toMatchObject({response:{code:'ROUTE_DURATION_REQUIRED'}});
        else await expect(op).rejects.toMatchObject({response:{code:scenario==='shift'||scenario==='early'?'SHIFT_RESERVATION_CONFLICT':'RESOURCE_ALREADY_BOOKED'}});
        expect(await routes.findOneByOrFail({id:f.route.id})).toEqual(before);
        expect(await db.getRepository(Job).findOneByOrFail({id:f.ownJob.id})).toMatchObject({assignedRouteId:null,status:'pending'});
        expect((await db.getRepository(Vehicle).findOneByOrFail({id:f.first.id})).status).toBe('available');
      } finally { vi.useRealTimers(); }
    });

  it('refuses to start a legacy single-point solve after a pickup is added', async () => {
    const f = await fixture();
    await db.getRepository(Job).update(f.ownJob.id, { pickupAddress: 'Origin' });
    await db.getRepository(Route).update(f.route.id, { driverId: f.ownDriver.id, totalDurationMinutes: 60 });
    await db.getRepository(Stop).save({ organizationId: f.own.organizationId, routeId: f.route.id,
      jobId: f.ownJob.id, jobStopId: randomUUID(), stopSequence: 1, status: 'PENDING' });
    await expect(service().startRoute(f.route.id, f.own)).rejects.toThrow('PICKUP_SOLVE_REQUIRED');
    expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).actualStart).toBeNull();
  });

  it('starts an active organization route atomically across route, vehicle and job rows', async () => {
    const f = await fixture();
    await db.getRepository(Route).update(f.route.id, { driverId: f.ownDriver.id, totalDurationMinutes:60 });
    await db.getRepository(Stop).save({organizationId:f.own.organizationId,routeId:f.route.id,
      jobId:f.ownJob.id,jobStopId:randomUUID(),stopSequence:1,status:'PENDING'});
    await service().startRoute(f.route.id, f.own);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'in_progress', organizationId: f.own.organizationId });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ status: 'in_progress', assignedRouteId: f.route.id });
      expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
        .toMatchObject({ status: 'in_route' });
    } finally { await fresh.destroy(); }
  });

  it.each(['missing driver', 'inactive driver', 'foreign driver', 'missing vehicle', 'no jobs'] as const)(
    'keeps a %s route planned when the legacy start endpoint is used', async (caseName) => {
      const f = await fixture();
      if (caseName !== 'missing driver') {
        await db.getRepository(Route).update(f.route.id, { driverId: caseName === 'foreign driver'
          ? f.otherDriver.id : f.ownDriver.id });
      }
      if (caseName === 'inactive driver') {
        await db.getRepository(Driver).update(f.ownDriver.id, { employmentStatus: 'inactive' });
      }
      if (caseName === 'missing vehicle') await db.getRepository(Route).update(f.route.id, { vehicleId: null });
      if (caseName === 'no jobs') await db.getRepository(Route).update(f.route.id, { jobIds: [], jobCount: 0 });
      const beforeRoute = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const beforeEventCount = await db.getRepository(Event).countBy({ routeId: f.route.id });

      await expect(service().startRoute(f.route.id, f.own)).rejects.toThrow('ROUTE_START_NOT_READY');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeRoute);
        expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
          .toMatchObject({ status: 'pending', assignedRouteId: null });
        expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id }))
          .toMatchObject({ status: 'available' });
        expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(beforeEventCount);
      } finally { await fresh.destroy(); }
    },
  );

  it('manual auto-dispatch queries only the caller organization and preserves foreign rows', async () => {
    const f = await fixture();
    const created: Array<{ organizationId: string; jobIds: string[] }> = [];
    const startRoute = vi.fn(async (routeId: string) => db.getRepository(Route).findOneByOrFail({ id: routeId }));
    const worker = new (compiled('modules/dispatch/dispatch.worker.js').DispatchWorker)(
      db.getRepository(Vehicle),
      db.getRepository(Job),
      config,
      {
        create: async (payload: { vehicleId: string; jobIds: string[] }, actor: { organizationId: string }) => {
          created.push({ organizationId: actor.organizationId, jobIds: payload.jobIds });
          return db.getRepository(Route).save({ organizationId: actor.organizationId,
            vehicleId: payload.vehicleId, jobIds: payload.jobIds, jobCount: payload.jobIds.length });
        },
        startRoute,
      },
      { emitRouteCreated: vi.fn(), emitVehicleStatusUpdate: vi.fn() },
      { touchWorkerHeartbeat: vi.fn(), markWorkerRunStarted: vi.fn(),
        markWorkerRunCompleted: vi.fn(), markWorkerRunFailed: vi.fn() },
    );

    const result = await worker.manualDispatch('distance', f.own.organizationId);
    expect(created).toEqual([{ organizationId: f.own.organizationId, jobIds: [f.ownJob.id] }]);
    expect(result.routeIds).toHaveLength(1);
    expect(startRoute).not.toHaveBeenCalled();

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: result.routeIds![0] }))
        .toMatchObject({ organizationId: f.own.organizationId, jobIds: [f.ownJob.id], status: 'planned' });
      expect(await fresh.getRepository(Route).countBy({ organizationId: f.foreign.organizationId })).toBe(0);
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.otherJob.id }))
        .toMatchObject({ organizationId: f.foreign.organizationId, assignedRouteId: null });
      expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.other.id }))
        .toMatchObject({ organizationId: f.foreign.organizationId, status: 'available' });
    } finally { await fresh.destroy(); }
  });

  it.each(['all', 'status', 'detail'])('%s read excludes a foreign nested vehicle but keeps the owned route', async (mode) => {
    const f = await fixture(); await db.getRepository(Route).update(f.route.id, { vehicleId: f.other.id });
    const rows = mode === 'detail' ? [await service().findOne(f.route.id, f.own)]
      : await service().findAll(mode === 'status' ? 'planned' : undefined, f.own);
    expect(rows.map((row: any) => row.id)).toEqual([f.route.id]);
    expect(rows[0].vehicle == null).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('FOREIGN PRIVATE VEHICLE');
    expect(rows[0].vehicleId).toBe(f.other.id);
  });

  it('retains owned vehicle details, list order/status filtering and unassigned routes', async () => {
    const f = await fixture();
    await db.getRepository(Route).update(f.route.id, { createdAt: new Date('2020-01-01') });
    const unassigned = await db.getRepository(Route).save({ organizationId: f.own.organizationId, jobIds: [], vehicleId: null, status: 'assigned' });
    await db.getRepository(Route).save({ organizationId: f.foreign.organizationId, jobIds: [], vehicleId: f.other.id });
    expect((await service().findOne(f.route.id, f.own)).vehicle.id).toBe(f.first.id);
    expect((await service().findAll(undefined, f.own)).map((r: any) => r.id)).toEqual([unassigned.id, f.route.id]);
    expect((await service().findAll('planned', f.own)).map((r: any) => r.id)).toEqual([f.route.id]);
    expect((await service().findOne(unassigned.id, f.own)).vehicle == null).toBe(true);
  });

  it.each(['foreign', 'deleted', 'unowned'])('does not repair a %s vehicle association on unrelated notes/version writes', async (kind) => {
    const f = await fixture();
    if (kind === 'deleted') await db.getRepository(Vehicle).softDelete(f.other.id);
    if (kind === 'unowned') await db.getRepository(Vehicle).update(f.other.id, { organizationId: null });
    await db.getRepository(Route).update(f.route.id, { vehicleId: f.other.id });
    const updated = await service().update(f.route.id, { notes: 'Owned note update' }, f.own);
    expect(updated.vehicle == null).toBe(true);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ vehicleId: f.other.id, notes: 'Original route' });
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(2);
    expect((await db.getRepository(Version).findOneByOrFail({ routeId: f.route.id, status: 'DRAFT' })).snapshot)
      .toMatchObject({ notes: 'Owned note update' });
  });

  it.each(['vehicle', 'job'])('does not runtime-adopt an organization-less %s during route creation', async (kind) => {
    const f = await fixture();
    const target = kind === 'vehicle' ? f.first : f.ownJob;
    const Entity = kind === 'vehicle' ? Vehicle : Job;
    await db.getRepository(Entity).update(target.id, { organizationId: null });
    const beforeRoutes = await db.getRepository(Route).count();
    const unowned = await db.getRepository(Entity).findOneByOrFail({ id: target.id });

    await expect((service() as any).ensureOrganizationScope(
      f.own.organizationId,
      kind === 'vehicle' ? [unowned] : [f.first],
      kind === 'job' ? [unowned] : [f.ownJob],
    )).rejects.toThrow(/WITHOUT_REVIEWED_ORGANIZATION_SCOPE/);

    expect((await db.getRepository(Entity).findOneByOrFail({ id: target.id })).organizationId).toBeNull();
    expect(await db.getRepository(Route).count()).toBe(beforeRoutes);
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
  });

  it.each(['vehicleId', 'driverId', 'jobIds'].flatMap((field) => ['foreign', 'missing', 'deleted'].map((kind) => [field, kind])))
  ('rejects %s %s references before route, version or event writes', async (field, kind) => {
    const f = await fixture();
    const candidate = field === 'vehicleId' ? f.other : field === 'driverId' ? f.otherDriver : f.otherJob;
    const Entity = field === 'vehicleId' ? Vehicle : field === 'driverId' ? Driver : Job;
    if (kind === 'deleted') {
      await db.getRepository(Entity).update(candidate.id, { organizationId: f.own.organizationId });
      await db.getRepository(Entity).softDelete(candidate.id);
    }
    const id = kind === 'missing' ? randomUUID() : candidate.id;
    const payload = { [field]: field === 'jobIds' ? [f.ownJob.id, id] : id, notes: 'MUST NOT SAVE' };
    await expect(service().update(f.route.id, payload, f.own)).rejects.toThrow(/not found/i);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ vehicleId: f.first.id, driverId: null, jobIds: [f.ownJob.id], notes: 'Original route' });
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    expect(await db.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
  });

  it('rejects linked-resource changes through a generic edit without changing the live route', async () => {
    const f = await fixture();
    await expect(service().update(f.route.id, {
      vehicleId: f.second.id, driverId: f.ownDriver.id, jobIds: [f.ownJob.id], notes: 'Changed route',
    }, f.own)).rejects.toThrow('ROUTE_VEHICLE_REQUIRES_REOPTIMIZATION');
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ vehicleId: f.first.id, driverId: null, notes: 'Original route' });
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    expect((await service().findOne(f.route.id, f.own)).vehicle.id).toBe(f.first.id);
  });

  it('preserves omitted references in a draft and rejects empty or duplicate job lists', async () => {
    const f = await fixture();
    await service().update(f.route.id, { notes: 'Only notes' }, f.own);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ vehicleId: f.first.id, jobIds: [f.ownJob.id], notes: 'Original route' });
    expect((await db.getRepository(Version).findOneByOrFail({ routeId: f.route.id, status: 'DRAFT' })).snapshot)
      .toMatchObject({ notes: 'Only notes' });
    await expect(service().update(f.route.id, { jobIds: [f.ownJob.id, f.ownJob.id] }, f.own))
      .rejects.toThrow('ROUTE_JOBS_REQUIRE_REOPTIMIZATION');
    await expect(service().update(f.route.id, { jobIds: [] }, f.own))
      .rejects.toThrow('ROUTE_JOBS_REQUIRE_REOPTIMIZATION');
    expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).jobIds).toEqual([f.ownJob.id]);
  });

  it('keeps deleted parent routes hidden', async () => {
    const f = await fixture(); await db.getRepository(Route).softDelete(f.route.id);
    expect(await service().findAll(undefined, f.own)).toEqual([]);
    await expect(service().findOne(f.route.id, f.own)).rejects.toThrow('not found');
    await expect(service().update(f.route.id, { notes: 'Denied' }, f.own)).rejects.toThrow('not found');
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
  });

  it('excludes foreign nested data from both HTTP list variants and detail', async () => {
    const f = await fixture(); await db.getRepository(Route).update(f.route.id, { vehicleId: f.other.id });
    const token = await session(await identity(f.own.organizationId, 'VIEWER'));
    for (const path of ['/api/dispatch/routes', '/api/dispatch/routes?status=planned', `/api/dispatch/routes/${f.route.id}`]) {
      const result = await request(app.getHttpServer()).get(path).auth(token, { type: 'bearer' }).expect(200);
      expect(JSON.stringify(result.body)).not.toContain('FOREIGN PRIVATE VEHICLE');
      const row = result.body.route || result.body.routes[0];
      expect(row.id).toBe(f.route.id); expect(row.vehicleId).toBe(f.other.id);
      expect(row.vehicle == null).toBe(true);
    }
  });

  it.each(['foreign', 'deleted'])('does not propagate a %s vehicle ID from an existing route to an assigned driver', async (kind) => {
    const f = await fixture();
    if (kind === 'deleted') {
      await db.getRepository(Vehicle).update(f.other.id, { organizationId: f.own.organizationId });
      await db.getRepository(Vehicle).softDelete(f.other.id);
    }
    await db.getRepository(Route).update(f.route.id, { vehicleId: f.other.id });
    await expect(service().assignDriver(f.route.id, f.ownDriver.id, f.own)).rejects.toThrow(/not found/i);
    expect(await db.getRepository(Driver).findOneByOrFail({ id: f.ownDriver.id }))
      .toMatchObject({ status: 'off_duty', currentVehicleId: null });
    expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).driverId).toBeNull();
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    expect(await db.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
  });

  it('does not update unrelated vehicles when assigning a driver to a vehicle-less route', async () => {
    const f = await fixture(); await db.getRepository(Route).update(f.route.id, { vehicleId: null });
    await service().assignDriver(f.route.id, f.ownDriver.id, f.own);
    for (const vehicle of [f.first, f.second, f.other]) {
      expect((await db.getRepository(Vehicle).findOneByOrFail({ id: vehicle.id })).status).toBe('available');
    }
    expect((await db.getRepository(Driver).findOneByOrFail({ id: f.ownDriver.id })).currentVehicleId).toBeNull();
  });

  it('rejects driver assignment during suspension without route, job, fleet, version, or event writes', async () => {
    const f = await fixture();
    await db.getRepository(Access).save({ organizationId: f.own.organizationId,
      status: 'suspended', version: 1, reason: 'Synthetic manual suspension', changedAt: new Date() });
    await expect(service().assignDriver(f.route.id, f.ownDriver.id, f.own))
      .rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ driverId: null, status: 'planned' });
      expect(await fresh.getRepository(Driver).findOneByOrFail({ id: f.ownDriver.id }))
        .toMatchObject({ status: 'off_duty', currentVehicleId: null });
      expect((await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.first.id })).status).toBe('available');
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ assignedRouteId: null, status: 'pending' });
      expect(await fresh.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('preserves valid assignment effects on only the selected owned driver, vehicle and jobs', async () => {
    const f = await fixture(); await service().assignDriver(f.route.id, f.ownDriver.id, f.own);
    expect(await db.getRepository(Driver).findOneByOrFail({ id: f.ownDriver.id }))
      .toMatchObject({ currentVehicleId: f.first.id, status: 'on_route' });
    expect((await db.getRepository(Vehicle).findOneByOrFail({ id: f.first.id })).status).toBe('in_route');
    expect((await db.getRepository(Vehicle).findOneByOrFail({ id: f.second.id })).status).toBe('available');
    expect((await db.getRepository(Vehicle).findOneByOrFail({ id: f.other.id })).status).toBe('available');
    expect(await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
      .toMatchObject({ assignedRouteId: f.route.id, status: 'assigned' });
    expect((await db.getRepository(Job).findOneByOrFail({ id: f.otherJob.id })).assignedRouteId).toBeNull();
  });

  it('proves HTTP rejection and valid fresh-session/connection readback with real version/event persistence', async () => {
    const f = await fixture(); const principal = await identity(f.own.organizationId); const token = await session(principal);
    const path = `/api/dispatch/routes/${f.route.id}`;
    for (const method of ['patch', 'put'] as const) {
      await request(app.getHttpServer())[method](path).auth(token, { type: 'bearer' })
        .send({ driverId: f.otherDriver.id, notes: 'MUST NOT SAVE' }).expect(404);
    }
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    for (const proposed of [
      { vehicleId: f.second.id }, { driverId: f.ownDriver.id },
      { jobIds: [] }, { objective: 'distance' },
    ]) {
      await request(app.getHttpServer()).patch(path).auth(token, { type: 'bearer' })
        .send(proposed).expect(400);
    }
    await request(app.getHttpServer()).patch(path).auth(token, { type: 'bearer' })
      .send({ notes: 'Draft note', plannedStart: '2030-01-02T10:00:00.000Z' }).expect(200);
    await request(app.getHttpServer()).patch(path).auth(token, { type: 'bearer' })
      .send({ notes: 'Fresh-session route' }).expect(200);
    const nextToken = await session(principal); expect(nextToken).not.toBe(token);
    const read = await request(app.getHttpServer()).get(path).auth(nextToken, { type: 'bearer' }).expect(200);
    expect(read.body.route).toMatchObject({ vehicleId: f.first.id, vehicle: { id: f.first.id }, notes: 'Original route' });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ vehicleId: f.first.id, driverId: null, notes: 'Original route', plannedStart: null });
      expect(await fresh.getRepository(Version).countBy({ routeId: f.route.id })).toBe(2);
      const draft = await fresh.getRepository(Version).findOneByOrFail({ routeId: f.route.id, status: 'DRAFT' });
      expect(draft.snapshot).toMatchObject({ notes: 'Fresh-session route', plannedStart: '2030-01-02T10:00:00.000Z' });
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id, eventType: 'ROUTE_DRAFT_UPDATED' })).toBe(2);
      await service().reviewRouteVersion(f.route.id, draft.id, f.own);
      await service().approveRouteVersion(f.route.id, draft.id, f.own);
      await service().publishRouteVersion(f.route.id, draft.id, f.own);
      const published = await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id });
      expect(published).toMatchObject({ vehicleId: f.first.id, driverId: null,
        notes: 'Fresh-session route', plannedStart: new Date('2030-01-02T10:00:00.000Z') });
      expect(published.routeData.route_version).toMatchObject({ versionId: draft.id, status: 'PUBLISHED' });
    } finally { await fresh.destroy(); }
  });

  it('preserves HTTP parent-tenant, authentication, role and terminal-state guards', async () => {
    const f = await fixture(); const path = `/api/dispatch/routes/${f.route.id}`;
    await request(app.getHttpServer()).get(path).expect(401);
    const other = await session(await identity(f.foreign.organizationId));
    await request(app.getHttpServer()).get(path).auth(other, { type: 'bearer' }).expect(404);
    await request(app.getHttpServer()).patch(path).auth(other, { type: 'bearer' }).send({ notes: 'Denied' }).expect(404);
    const viewer = await session(await identity(f.own.organizationId, 'VIEWER'));
    await request(app.getHttpServer()).patch(path).auth(viewer, { type: 'bearer' }).send({ notes: 'Denied' }).expect(403);
    const dispatcher = await session(await identity(f.own.organizationId));
    await db.getRepository(Route).update(f.route.id, { status: 'completed' });
    await request(app.getHttpServer()).patch(path).auth(dispatcher, { type: 'bearer' }).send({ status: 'planned' }).expect(400);
    expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).status).toBe('completed');
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
  });

  async function versionFixture(f: Awaited<ReturnType<typeof fixture>>, snapshot: Record<string, unknown>) {
    const published = await db.getRepository(Version).save({ routeId: f.route.id, organizationId: f.own.organizationId,
      versionNumber: 1, status: 'PUBLISHED', snapshot: { route: { jobIds: [f.ownJob.id] } } });
    const approved = await db.getRepository(Version).save({ routeId: f.route.id, organizationId: f.own.organizationId,
      versionNumber: 2, status: 'APPROVED', snapshot: { vehicleId: f.route.vehicleId, routeData: f.route.routeData, ...snapshot } });
    return { published, approved };
  }

  it('denies a legacy route edit after suspension without creating a draft or event', async () => {
    const f = await fixture();
    await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended', version: 1 });
    await expect(service().update(f.route.id, { notes: 'MUST NOT SAVE' }, f.own))
      .rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ notes: 'Original route' });
      expect(await fresh.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it.each(['assign','start','publish-version'] as const)(
    'legacy %s cannot double-book an overnight resource; refusal rolls back every write', async action => {
      const f = await fixture();
      const routeRepo = db.getRepository(Route), versions = db.getRepository(Version);
      // Starting now must also see another actually running route; version
      // publication moves an already-assigned 11:00 route back into 08:00.
      const morning = '2030-01-03T08:00:00-06:00', after = '2030-01-03T11:00:00-06:00';
      if(action==='start') await db.getRepository(Stop).save({organizationId:f.own.organizationId,routeId:f.route.id,
        jobId:f.ownJob.id,jobStopId:randomUUID(),stopSequence:1,status:'PENDING'});
      await routeRepo.update(f.route.id,{plannedStart:new Date(action==='assign'?morning:after),totalDurationMinutes:45,
        driverId: action==='assign'?null:f.ownDriver.id, status:action==='publish-version'?'assigned':'planned'});
      await routeRepo.save({organizationId:f.own.organizationId,vehicleId:action==='assign'?f.second.id:f.first.id,
        driverId:action==='assign'?f.ownDriver.id:null,status:action==='start'?'in_progress':'assigned',
        plannedStart:new Date('2030-01-02T23:00:00-06:00'),totalDurationMinutes:660,jobIds:[]});
      const v = action==='publish-version' ? await versionFixture(f,{plannedStart:morning,route:{jobIds:[f.ownJob.id]}}) : null;
      const before = await routeRepo.findOneByOrFail({id:f.route.id}), beforeCount = await versions.countBy({routeId:f.route.id});
      const op = action==='assign'?service().assignDriver(f.route.id,f.ownDriver.id,f.own):
        action==='start'?service().startRoute(f.route.id,f.own):service().publishRouteVersion(f.route.id,v!.approved.id,f.own);
      await expect(op).rejects.toMatchObject({response:{code:'RESOURCE_ALREADY_BOOKED'}});
      expect(await routeRepo.findOneByOrFail({id:f.route.id})).toEqual(before);
      expect(await versions.countBy({routeId:f.route.id})).toBe(beforeCount);
      if(v) expect((await versions.findOneByOrFail({id:v.approved.id})).status).toBe('APPROVED');
      expect(await db.getRepository(Job).findOneByOrFail({id:f.ownJob.id})).toMatchObject({status:'pending',assignedRouteId:null});
      expect(await db.getRepository(Event).countBy({routeId:f.route.id})).toBe(0);
    });

  it('legacy assignment is allowed at, not one second before, a different driver’s overnight truck handoff',async()=>{
    const f=await fixture(), other=await db.getRepository(Driver).save({organizationId:f.own.organizationId,
      firstName:'Night',lastName:'Synthetic',phone:'5550100000',email:randomUUID()+'@example.test',
      licenseNumber:randomUUID(),licenseExpiryDate:new Date('2031-01-01')});
    await db.getRepository(Shift).save({driverId:other.id,vehicleId:f.first.id,shiftDate:'2030-01-02',
      scheduledStart:'2030-01-02T23:00:00-06:00',scheduledEnd:'2030-01-03T10:00:00-06:00',status:'scheduled'});
    const routes=db.getRepository(Route);
    await routes.update(f.route.id,{plannedStart:new Date('2030-01-03T09:59:59-06:00'),totalDurationMinutes:60});
    await expect(service().assignDriver(f.route.id,f.ownDriver.id,f.own)).rejects.toMatchObject({response:{code:'SHIFT_RESERVATION_CONFLICT'}});
    await routes.update(f.route.id,{plannedStart:new Date('2030-01-03T10:00:00-06:00')});
    await expect(service().assignDriver(f.route.id,f.ownDriver.id,f.own)).resolves.toMatchObject({status:'assigned',driverId:f.ownDriver.id});
  });

  it('denies a legacy version publish after suspension without superseding or changing the route', async () => {
    const f = await fixture();
    const versions = await versionFixture(f, { route: { jobIds: [f.ownJob.id] }, driverId: f.ownDriver.id });
    await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended', version: 1 });
    await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own))
      .rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ driverId: null });
      expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.published.id }))
        .toMatchObject({ status: 'PUBLISHED' });
      expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id }))
        .toMatchObject({ status: 'APPROVED' });
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it.each(['update', 'publish'] as const)(
    'makes legacy %s wait for suspension before any route or version write', async (action) => {
      const f = await fixture();
      const versions = action === 'publish'
        ? await versionFixture(f, { route: { jobIds: [f.ownJob.id] }, driverId: f.ownDriver.id })
        : null;
      const writer = db.createQueryRunner();
      await writer.connect();
      await writer.startTransaction();
      try {
        await writer.manager.getRepository(Organization).findOne({
          where: { id: f.own.organizationId }, lock: { mode: 'pessimistic_write' },
        });
        const actionPromise = action === 'update'
          ? service().update(f.route.id, { notes: 'MUST NOT SAVE' }, f.own)
          : service().publishRouteVersion(f.route.id, versions!.approved.id, f.own);
        expect(await Promise.race([
          actionPromise.then(() => 'settled', () => 'settled'),
          new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
        ])).toBe('waiting');
        await writer.manager.getRepository(Access).save({
          organizationId: f.own.organizationId, status: 'suspended', version: 1,
        });
        await writer.commitTransaction();
        await expect(actionPromise).rejects.toThrow('Customer service is unavailable');
        const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
        try {
          expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
            .toMatchObject({ notes: 'Original route', driverId: null });
          expect(await fresh.getRepository(Version).countBy({ routeId: f.route.id }))
            .toBe(versions ? 2 : 0);
          if (versions) {
            expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.published.id }))
              .toMatchObject({ status: 'PUBLISHED' });
            expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id }))
              .toMatchObject({ status: 'APPROVED' });
          }
          expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
        } finally { await fresh.destroy(); }
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        await writer.release();
      }
    },
  );

  it('rolls back version supersession when route publication persistence fails', async () => {
    const f = await fixture();
    const versions = await versionFixture(f, { route: { jobIds: [f.ownJob.id] }, driverId: f.ownDriver.id });
    await db.query(`CREATE FUNCTION "${schema}".reject_synthetic_publish() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = '${f.route.id}'::uuid AND NEW.driver_id IS NOT NULL THEN
          RAISE EXCEPTION 'synthetic publish persistence failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_synthetic_publish BEFORE UPDATE ON "${schema}".routes
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_synthetic_publish()`);
    try {
      await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own))
        .rejects.toThrow('synthetic publish persistence failure');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
          .toMatchObject({ driverId: null });
        expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.published.id }))
          .toMatchObject({ status: 'PUBLISHED' });
        expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id }))
          .toMatchObject({ status: 'APPROVED' });
        expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`DROP TRIGGER reject_synthetic_publish ON "${schema}".routes`);
      await db.query(`DROP FUNCTION "${schema}".reject_synthetic_publish()`);
    }
  });

  it.each(['list', 'snapshot', 'review', 'approve'] as const)(
    'does not mutate legacy route versions via %s after suspension', async (action) => {
      const f = await fixture();
      const draft = ['review', 'approve'].includes(action)
        ? await db.getRepository(Version).save({ routeId: f.route.id,
            organizationId: f.own.organizationId, versionNumber: 1, status: 'DRAFT',
            snapshot: { route: { jobIds: [f.ownJob.id] } } })
        : null;
      await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended', version: 1 });
      const s = service();
      const operation = action === 'list' ? s.listRouteVersions(f.route.id, f.own)
        : action === 'snapshot' ? s.createRouteVersionSnapshot(f.route.id, f.own)
        : action === 'review' ? s.reviewRouteVersion(f.route.id, draft.id, f.own)
        : s.approveRouteVersion(f.route.id, draft.id, f.own);
      await expect(operation).rejects.toThrow('Customer service is unavailable');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Version).countBy({ routeId: f.route.id }))
          .toBe(draft ? 1 : 0);
        if (draft) expect(await fresh.getRepository(Version).findOneByOrFail({ id: draft.id }))
          .toMatchObject({ status: 'DRAFT' });
        expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
      } finally { await fresh.destroy(); }
    },
  );

  it.each(['driverId', 'jobIds'].flatMap((field) => ['foreign', 'missing', 'deleted'].map((kind) => [field, kind])))
  ('rejects publishing %s %s references before superseding a published version', async (field, kind) => {
    const f = await fixture(); const entity = field === 'driverId' ? Driver : Job;
    const candidate = field === 'driverId' ? f.otherDriver : f.otherJob;
    if (kind === 'deleted') {
      await db.getRepository(entity).update(candidate.id, { organizationId: f.own.organizationId });
      await db.getRepository(entity).softDelete(candidate.id);
    }
    const id = kind === 'missing' ? randomUUID() : candidate.id;
    const snapshot = field === 'driverId' ? { driverId: id, route: { jobIds: [f.ownJob.id] } }
      : { driverId: f.ownDriver.id, route: { jobIds: [f.ownJob.id, id] } };
    const versions = await versionFixture(f, snapshot);
    const before = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own)).rejects.toThrow(/not found/i);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(before);
    expect((await db.getRepository(Version).findOneByOrFail({ id: versions.published.id })).status).toBe('PUBLISHED');
    expect((await db.getRepository(Version).findOneByOrFail({ id: versions.approved.id })).status).toBe('APPROVED');
    expect(await db.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
  });

  it('validates retained route references when a snapshot omits them', async () => {
    const f = await fixture(); await db.getRepository(Route).update(f.route.id, { driverId: f.otherDriver.id });
    const versions = await versionFixture(f, { route: {} });
    await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own)).rejects.toThrow(/not found/i);
    expect((await db.getRepository(Version).findOneByOrFail({ id: versions.published.id })).status).toBe('PUBLISHED');
  });

  it('rejects an approved old version whose job was reassigned to another owned route', async () => {
    const f = await fixture();
    const versions = await versionFixture(f, { route: { jobIds: [f.ownJob.id] }, driverId: f.ownDriver.id });
    const target = await db.getRepository(Route).save({ organizationId: f.own.organizationId,
      vehicleId: f.second.id, jobIds: [f.ownJob.id], jobCount: 1, routeData: verifiedRouteData });
    await db.getRepository(Route).update(f.route.id, { jobIds: [], jobCount: 0 });
    await db.getRepository(Job).update(f.ownJob.id, { assignedRouteId: target.id, status: 'assigned' });
    await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own))
      .rejects.toThrow('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).jobIds).toEqual([]);
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ assignedRouteId: target.id });
      expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.published.id }))
        .toMatchObject({ status: 'PUBLISHED' });
      expect(await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id }))
        .toMatchObject({ status: 'APPROVED' });
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('does not resurrect an old approved job set after the job becomes unassigned on another route', async () => {
    const f = await fixture();
    const versions = await versionFixture(f, { route: { jobIds: [f.ownJob.id] }, driverId: f.ownDriver.id });
    const target = await db.getRepository(Route).save({ organizationId: f.own.organizationId,
      vehicleId: f.second.id, jobIds: [], jobCount: 0, routeData: verifiedRouteData });
    const stop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId,
      routeId: target.id, jobId: f.ownJob.id, jobStopId: randomUUID(), stopSequence: 1 });
    await db.getRepository(Route).update(f.route.id, { jobIds: [], jobCount: 0 });
    await db.getRepository(Job).update(f.ownJob.id, { assignedRouteId: null, status: 'pending' });
    await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own))
      .rejects.toThrow('ROUTE_JOB_SET_CHANGED');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).jobIds).toEqual([]);
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).assignedRouteId).toBeNull();
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: stop.id })).routeId).toBe(target.id);
      expect((await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id })).status).toBe('APPROVED');
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it.each(['requested', 'approved'] as const)(
    'does not publish an old verified version through a %s reroute hold', async (state) => {
      const f = await fixture();
      const versions = await versionFixture(f, { route: { jobIds: [f.ownJob.id] },
        driverId: f.ownDriver.id, routeData: verifiedRouteData });
      const pending = await service().requestReroute(f.route.id, {
        action: 'hold_stop', exceptionCategory: 'traffic_delay', reason: 'Synthetic blocked route',
        requestPayload: { jobId: f.ownJob.id },
      }, f.own);
      if (state === 'approved') {
        await service().approveReroute(f.route.id, pending.id, { reviewNote: 'Review approved' }, f.own);
      }
      const beforeRoute = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const beforeEvents = await db.getRepository(Event).countBy({ routeId: f.route.id });
      await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own))
        .rejects.toThrow('ROUTE_REROUTE_PENDING');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeRoute);
        expect((await fresh.getRepository(Reroute).findOneByOrFail({ id: pending.id })).status).toBe(state);
        expect((await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id })).status).toBe('APPROVED');
        expect((await fresh.getRepository(Version).findOneByOrFail({ id: versions.published.id })).status).toBe('PUBLISHED');
        expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(beforeEvents);
      } finally { await fresh.destroy(); }
    },
  );

  it('does not replay a pre-reroute approved version after that reroute is applied', async () => {
    const f = await fixture();
    const versions = await versionFixture(f, { route: { jobIds: [f.ownJob.id] },
      driverId: f.ownDriver.id, routeData: verifiedRouteData });
    const pending = await service().requestReroute(f.route.id, {
      action: 'hold_stop', exceptionCategory: 'traffic_delay', reason: 'Synthetic blocked route',
      requestPayload: { jobId: f.ownJob.id },
    }, f.own);
    await service().approveReroute(f.route.id, pending.id, {}, f.own);
    await service().applyReroute(f.route.id, pending.id, {}, f.own);
    const beforeRoute = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    const beforeEvents = await db.getRepository(Event).countBy({ routeId: f.route.id });
    expect(beforeRoute.routeData.reroute_state).toBe('applied');
    await expect(service().publishRouteVersion(f.route.id, versions.approved.id, f.own))
      .rejects.toThrow('ROUTE_VERSION_STALE_AFTER_REROUTE');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeRoute);
      expect((await fresh.getRepository(Reroute).findOneByOrFail({ id: pending.id })).status).toBe('applied');
      expect((await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id })).status).toBe('APPROVED');
      expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(beforeEvents);
    } finally { await fresh.destroy(); }
  });

  it.each(['assign', 'start', 'complete', 'cancel'] as const)(
    'does not let %s reclaim or change a job now owned by another route', async (action) => {
      const f = await fixture();
      const target = await db.getRepository(Route).save({ organizationId: f.own.organizationId,
        vehicleId: f.second.id, jobIds: [f.ownJob.id], jobCount: 1, routeData: verifiedRouteData });
      if (action === 'start') {
        await db.getRepository(Route).update(f.route.id, { driverId: f.ownDriver.id, totalDurationMinutes:60 });
        await db.getRepository(Stop).save({organizationId:f.own.organizationId,routeId:f.route.id,
          jobId:f.ownJob.id,jobStopId:randomUUID(),stopSequence:1,status:'PENDING'});
      }
      if (action === 'complete' || action === 'cancel') {
        await db.getRepository(Route).update(f.route.id, { status: 'in_progress' });
      }
      await db.getRepository(Job).update(f.ownJob.id, { assignedRouteId: target.id, status: 'assigned' });
      const beforeRoute = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const beforeJob = await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id });
      const operation = action === 'assign'
        ? service().assignDriver(f.route.id, f.ownDriver.id, f.own)
        : action === 'start'
          ? service().startRoute(f.route.id, f.own)
          : action === 'complete'
            ? service().completeRoute(f.route.id, f.own)
            : service().cancelRoute(f.route.id, f.own);
      await expect(operation).rejects.toThrow('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeRoute);
        expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).toEqual(beforeJob);
        expect(await fresh.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
        expect(await fresh.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
      } finally { await fresh.destroy(); }
    },
  );

  it('publishes owned snapshot references through HTTP and proves fresh-session/database readback', async () => {
    const f = await fixture(); const principal = await identity(f.own.organizationId, 'ADMIN');
    const versions = await versionFixture(f, { route: { jobIds: [f.ownJob.id], totalDistanceKm: 8, totalDurationMinutes: 20 },
      driverId: f.ownDriver.id, routeData: f.route.routeData });
    const path = `/api/dispatch/routes/${f.route.id}/versions/${versions.approved.id}/publish`;
    const token = await session(principal);
    await request(app.getHttpServer()).post(path).auth(token, { type: 'bearer' }).send({}).expect(201);
    const nextToken = await session(principal); expect(nextToken).not.toBe(token);
    const read = await request(app.getHttpServer()).get(`/api/dispatch/routes/${f.route.id}`)
      .auth(nextToken, { type: 'bearer' }).expect(200);
    expect(read.body.route).toMatchObject({ driverId: f.ownDriver.id, jobIds: [f.ownJob.id], jobCount: 1,
      routeData: { route_version: { versionId: versions.approved.id, status: 'PUBLISHED' } } });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Version).findOneByOrFail({ id: versions.published.id })).status).toBe('SUPERSEDED');
      expect((await fresh.getRepository(Version).findOneByOrFail({ id: versions.approved.id })).status).toBe('PUBLISHED');
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).driverId).toBe(f.ownDriver.id);
    } finally { await fresh.destroy(); }
  });

  it.each(['vehicleId', 'driverId'].flatMap((field) => ['preview', 'request', 'apply'].map((mode) => [field, mode])))
  ('rejects foreign linked %s before %s diagnostics disclose it or create side effects', async (field, mode) => {
    const f = await fixture();
    await db.getRepository(Vehicle).update(f.other.id, { capacityWeightKg: 0.5 });
    await db.getRepository(Driver).update(f.otherDriver.id, { certifications: ['foreign-private-certification'] });
    await db.getRepository(Job).update(f.ownJob.id, { weight: 10 });
    await db.getRepository(Route).update(f.route.id, { [field]: field === 'vehicleId' ? f.other.id : f.otherDriver.id });
    const payload = { jobId: f.ownJob.id, requiredSkillsByJob: { [f.ownJob.id]: ['required-skill'] } };
    let approved: any;
    if (mode === 'apply') approved = await db.getRepository(Reroute).save({ organizationId: f.own.organizationId,
      routeId: f.route.id, exceptionCategory: 'traffic_delay', action: 'hold_stop', status: 'approved',
      reason: 'Synthetic request', requestPayload: payload });
    const before = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    const action = mode === 'preview' ? service().previewReroute(f.route.id, 'hold_stop', payload, f.own)
      : mode === 'request' ? service().requestReroute(f.route.id, { action: 'hold_stop', exceptionCategory: 'traffic_delay',
        reason: 'Synthetic request', requestPayload: payload }, f.own)
      : service().applyReroute(f.route.id, approved.id, {}, f.own);
    await expect(action).rejects.toThrow(/not found/i);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(before);
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    expect(await db.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
    expect(await db.getRepository(Reroute).countBy({ routeId: f.route.id })).toBe(mode === 'apply' ? 1 : 0);
    if (approved) expect((await db.getRepository(Reroute).findOneByOrFail({ id: approved.id })).status).toBe('approved');
  });

  it.each(['preview', 'request'])('%s diagnostics treat foreign job details as unavailable', async (mode) => {
    const f = await fixture(); await db.getRepository(Route).update(f.route.id, { jobIds: [f.otherJob.id] });
    await db.getRepository(Job).update(f.otherJob.id, {
      timeWindowStart: new Date('2001-02-03T10:00:00Z'), timeWindowEnd: new Date('2001-02-03T11:00:00Z'),
    });
    const payload = { jobId: f.otherJob.id, plannedStart: '2030-01-01T10:00:00Z' };
    const result = mode === 'preview' ? await service().previewReroute(f.route.id, 'hold_stop', payload, f.own)
      : await service().requestReroute(f.route.id, { action: 'hold_stop', exceptionCategory: 'traffic_delay',
        reason: 'Synthetic request', requestPayload: payload }, f.own);
    const diagnostics = result.constraintDiagnostics || result.plannerDiagnostics.advancedConstraints;
    expect(diagnostics.reasonCodes).toContain('JOB_DATA_MISSING');
    expect(diagnostics.timeWindowViolations).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('2001-02-03');
    if (mode === 'request') {
      const stored = await db.getRepository(Reroute).findOneByOrFail({ id: result.id });
      expect(JSON.stringify(stored.plannerDiagnostics)).not.toContain('2001-02-03');
      expect(stored.plannerDiagnostics.advancedConstraints.reasonCodes).toContain('JOB_DATA_MISSING');
    }
  });

  it.each(['planned', 'completed'])('does not expose a foreign target route status (%s) in HTTP preview', async (status) => {
    const f = await fixture(); const target = await db.getRepository(Route).save({ organizationId: f.foreign.organizationId,
      jobIds: [], status });
    const token = await session(await identity(f.own.organizationId));
    const response = await request(app.getHttpServer()).post(`/api/dispatch/routes/${f.route.id}/reroute/preview`)
      .auth(token, { type: 'bearer' }).send({ action: 'reassign_stop_to_route', payload: {
        jobId: f.ownJob.id, targetRouteId: target.id,
      } }).expect(201);
    expect(response.body.preview.constraintDiagnostics.reasonCodes).toContain('TARGET_ROUTE_NOT_FOUND');
    expect(response.body.preview.constraintDiagnostics.reasonCodes).not.toContain('TARGET_ROUTE_INCOMPATIBLE');
  });

  it('keeps owned capacity, skill and target-route diagnostics available', async () => {
    const f = await fixture(); await db.getRepository(Route).update(f.route.id, { driverId: f.ownDriver.id });
    await db.getRepository(Vehicle).update(f.first.id, { capacityWeightKg: 5 });
    await db.getRepository(Job).update(f.ownJob.id, { weight: 10 });
    await db.getRepository(Driver).update(f.ownDriver.id, { certifications: ['owned-certification'] });
    const result = await service().previewReroute(f.route.id, 'hold_stop', { jobId: f.ownJob.id,
      requiredSkillsByJob: { [f.ownJob.id]: ['required-skill'] } }, f.own);
    expect(result.constraintDiagnostics.capacityConflicts).toContainEqual({ metric: 'weight_kg', demand: 10, capacity: 5, overBy: 5 });
    expect(result.constraintDiagnostics.skillMismatches[0].availableSkills).toEqual(['owned-certification']);
    const target = await db.getRepository(Route).save({ organizationId: f.own.organizationId, jobIds: [], status: 'completed' });
    const targetResult = await service().previewReroute(f.route.id, 'reassign_stop_to_route', {
      jobId: f.ownJob.id, targetRouteId: target.id,
    }, f.own);
    expect(targetResult.constraintDiagnostics.reasonCodes).toContain('TARGET_ROUTE_INCOMPATIBLE');
  });

  it.each(['vehicleId', 'driverId', 'jobIds'].flatMap(field => ['foreign', 'missing', 'deleted']
    .filter(kind => field !== 'vehicleId' || kind !== 'missing').map(kind => [field, kind])))
  ('rejects reorder with %s %s before version, route, stop or optimizer effects', async (field, kind) => {
    const f = await fixture();
    const entity = field === 'vehicleId' ? Vehicle : field === 'driverId' ? Driver : Job;
    const candidate = field === 'vehicleId' ? f.other : field === 'driverId' ? f.otherDriver : f.otherJob;
    if (kind === 'deleted') {
      await db.getRepository(entity).update(candidate.id, { organizationId: f.own.organizationId });
      await db.getRepository(entity).softDelete(candidate.id);
    }
    const id = kind === 'missing' ? randomUUID() : candidate.id;
    await db.getRepository(Route).update(f.route.id, { [field]: field === 'jobIds' ? [id] : id });
    const before = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    const stop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId, routeId: f.route.id,
      jobId: before.jobIds[0], jobStopId: randomUUID(), stopSequence: 1 });
    optimizerPost.mockClear();
    await expect(service().reorderStops(f.route.id, before.jobIds, f.own)).rejects.toThrow(/not found/i);
    expect(optimizerPost).not.toHaveBeenCalled();
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(before);
    expect(await db.getRepository(Stop).findOneByOrFail({ id: stop.id })).toEqual(stop);
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    expect(await db.getRepository(Event).countBy({ routeId: f.route.id })).toBe(0);
  });

  it('retains the database foreign-key guard against a nonexistent route vehicle', async () => {
    const f = await fixture();
    await expect(db.getRepository(Route).update(f.route.id, { vehicleId: randomUUID() }))
      .rejects.toMatchObject({ driverError: { code: '23503' } });
    expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).vehicleId).toBe(f.first.id);
  });

  async function moveFixture() {
    const f = await fixture();
    const target = await db.getRepository(Route).save({ organizationId: f.own.organizationId,
      vehicleId: f.second.id, jobIds: [], jobCount: 0, routeData: verifiedRouteData });
    const stop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId, routeId: f.route.id,
      jobId: f.ownJob.id, jobStopId: randomUUID(), stopSequence: 1 });
    return { ...f, target, stop };
  }

  it('does not move the last pickup pair via the single-point optimizer', async () => {
    const f = await moveFixture();
    const pickup = f.stop.jobStopId, delivery = randomUUID();
    await db.getRepository(Job).update(f.ownJob.id, { pickupAddress: 'Origin', assignedRouteId: f.route.id });
    await db.getRepository(Stop).save({ organizationId: f.own.organizationId, routeId: f.route.id,
      jobId: f.ownJob.id, jobStopId: delivery, stopSequence: 2 });
    await db.getRepository(Route).update(f.route.id, { routeData: { ...f.route.routeData, solvedStopIds: [pickup, delivery] } });
    optimizerPost.mockClear();
    await expect(service().moveStopToRoute(f.route.id,
      { jobId: f.ownJob.id, targetRouteId: f.target.id }, f.own)).rejects.toThrow('PICKUP_SOLVE_REQUIRED');
    expect(optimizerPost).not.toHaveBeenCalled();
    expect(await db.getRepository(Stop).countBy({ routeId: f.route.id })).toBe(2);
    expect(await db.getRepository(Stop).countBy({ routeId: f.target.id })).toBe(0);
    expect((await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).assignedRouteId).toBe(f.route.id);
  });

  it('moves every future stop of a multi-stop job together', async () => {
    const f = await moveFixture();
    const sibling = await db.getRepository(Stop).save({ organizationId: f.own.organizationId,
      routeId: f.route.id, jobId: f.ownJob.id, jobStopId: randomUUID(), stopSequence: 2 });
    optimizerSuccess();
    const moved = await service().moveStopToRoute(f.route.id,
      { jobId: f.ownJob.id, targetRouteId: f.target.id }, f.own);
    expect(moved.sourceRoute.jobIds).toEqual([]);
    expect(moved.targetRoute.jobIds).toEqual([f.ownJob.id]);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const stops = await fresh.getRepository(Stop).find({ where: { jobId: f.ownJob.id }, order: { stopSequence: 'ASC' } });
      expect(stops.map((stop) => [stop.id, stop.routeId, stop.stopSequence]))
        .toEqual([[f.stop.id, f.target.id, 1], [sibling.id, f.target.id, 2]]);
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).assignedRouteId)
        .toBe(f.target.id);
    } finally { await fresh.destroy(); }
  });

  it.each(['reorder', 'move'] as const)(
    'denies suspended %s without optimizer, route, stop, version, job or event effects', async (mode) => {
      const f = await moveFixture();
      await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended', version: 1 });
      const beforeSource = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const beforeTarget = await db.getRepository(Route).findOneByOrFail({ id: f.target.id });
      const beforeStop = await db.getRepository(Stop).findOneByOrFail({ id: f.stop.id });
      const beforeJob = await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id });
      optimizerPost.mockClear();
      const operation = mode === 'reorder'
        ? service().reorderStops(f.route.id, [f.ownJob.id], f.own)
        : service().moveStopToRoute(f.route.id, { jobId: f.ownJob.id, targetRouteId: f.target.id }, f.own);
      await expect(operation).rejects.toThrow('Customer service is unavailable');
      expect(optimizerPost).not.toHaveBeenCalled();
      expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeSource);
      expect(await db.getRepository(Route).findOneByOrFail({ id: f.target.id })).toEqual(beforeTarget);
      expect(await db.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).toEqual(beforeStop);
      expect(await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).toEqual(beforeJob);
      for (const routeId of [f.route.id, f.target.id]) {
        expect(await db.getRepository(Version).countBy({ routeId })).toBe(0);
        expect(await db.getRepository(Event).countBy({ routeId })).toBe(0);
      }
    },
  );

  it('reorders two persisted stops without a unique sequence collision', async () => {
    const f = await moveFixture();
    const secondJob = await db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), f.own.organizationId),
      customerName: 'Synthetic second customer', pickupAddress: '', deliveryAddress: 'Second delivery',
      deliveryLocation: { lat: 5, lng: 6 },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'), timeWindowEnd: new Date('2030-01-01T12:00:00Z') });
    await db.getRepository(Route).update(f.route.id, { jobIds: [f.ownJob.id, secondJob.id], jobCount: 2 });
    const secondStop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId,
      routeId: f.route.id, jobId: secondJob.id, jobStopId: randomUUID(), stopSequence: 2 });
    optimizerSuccess();
    const updated = await service().reorderStops(f.route.id, [secondJob.id, f.ownJob.id], f.own);
    expect(updated.jobIds).toEqual([secondJob.id, f.ownJob.id]);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: secondStop.id })).stopSequence).toBe(1);
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).stopSequence).toBe(2);
    } finally { await fresh.destroy(); }
  });

  it.each(['reorder', 'move'] as const)(
    'makes %s wait for a suspension that wins after optimizer preflight', async (mode) => {
      const f = await moveFixture();
      const writer = db.createQueryRunner();
      await writer.connect();
      await writer.startTransaction();
      try {
        await writer.manager.getRepository(Organization).findOne({
          where: { id: f.own.organizationId }, lock: { mode: 'pessimistic_write' },
        });
        optimizerSuccess();
        const action = mode === 'reorder'
          ? service().reorderStops(f.route.id, [f.ownJob.id], f.own)
          : service().moveStopToRoute(f.route.id,
            { jobId: f.ownJob.id, targetRouteId: f.target.id }, f.own);
        expect(await Promise.race([
          action.then(() => 'settled', () => 'settled'),
          new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
        ])).toBe('waiting');
        await writer.manager.getRepository(Access).save({
          organizationId: f.own.organizationId, status: 'suspended', version: 1,
        });
        await writer.commitTransaction();
        await expect(action).rejects.toThrow('Customer service is unavailable');
        const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
        try {
          expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).jobIds)
            .toEqual([f.ownJob.id]);
          expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.target.id })).jobIds)
            .toEqual([]);
          expect(await fresh.getRepository(Stop).findOneByOrFail({ id: f.stop.id }))
            .toMatchObject({ routeId: f.route.id, stopSequence: 1 });
          expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
            .toMatchObject({ assignedRouteId: null });
          expect(await fresh.getRepository(Version).countBy({ organizationId: f.own.organizationId })).toBe(0);
          expect(await fresh.getRepository(Event).countBy({ organizationId: f.own.organizationId })).toBe(0);
        } finally { await fresh.destroy(); }
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        await writer.release();
      }
    },
  );

  it.each(['reorder', 'move'] as const)(
    'rolls back %s route, version, stop and job writes if its final event fails', async (mode) => {
      const f = await moveFixture();
      const beforeSource = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const beforeTarget = await db.getRepository(Route).findOneByOrFail({ id: f.target.id });
      const beforeStop = await db.getRepository(Stop).findOneByOrFail({ id: f.stop.id });
      const beforeJob = await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id });
      const eventType = mode === 'reorder' ? 'ROUTE_REORDERED' : 'ROUTE_STOP_MOVED_IN';
      await db.query(`CREATE FUNCTION "${schema}".reject_synthetic_route_edit_event() RETURNS trigger AS $$
        BEGIN
          IF NEW.organization_id = '${f.own.organizationId}'::uuid AND NEW.event_type = '${eventType}' THEN
            RAISE EXCEPTION 'synthetic route edit event failure';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await db.query(`CREATE TRIGGER reject_synthetic_route_edit_event BEFORE INSERT ON "${schema}".dispatch_events
        FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_synthetic_route_edit_event()`);
      try {
        optimizerSuccess();
        const action = mode === 'reorder'
          ? service().reorderStops(f.route.id, [f.ownJob.id], f.own)
          : service().moveStopToRoute(f.route.id,
            { jobId: f.ownJob.id, targetRouteId: f.target.id }, f.own);
        await expect(action).rejects.toThrow('synthetic route edit event failure');
        const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
        try {
          expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeSource);
          expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.target.id })).toEqual(beforeTarget);
          expect(await fresh.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).toEqual(beforeStop);
          expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).toEqual(beforeJob);
          expect(await fresh.getRepository(Version).countBy({ organizationId: f.own.organizationId })).toBe(0);
          expect(await fresh.getRepository(Event).countBy({ organizationId: f.own.organizationId })).toBe(0);
        } finally { await fresh.destroy(); }
      } finally {
        await db.query(`DROP TRIGGER reject_synthetic_route_edit_event ON "${schema}".dispatch_events`);
        await db.query(`DROP FUNCTION "${schema}".reject_synthetic_route_edit_event()`);
      }
    },
  );

  it('moves into a target with occupied legacy temporary sequences without collision', async () => {
    const f = await moveFixture();
    const makeJob = (name: string) => db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), f.own.organizationId),
      customerName: name, pickupAddress: '', deliveryAddress: 'Synthetic delivery',
      deliveryLocation: { lat: 5, lng: 6 },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'), timeWindowEnd: new Date('2030-01-01T12:00:00Z') });
    const first = await makeJob('Target first');
    const second = await makeJob('Target second');
    await db.getRepository(Route).update(f.target.id, { jobIds: [first.id, second.id], jobCount: 2 });
    const firstStop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId,
      routeId: f.target.id, jobId: first.id, jobStopId: randomUUID(), stopSequence: 1000 });
    const secondStop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId,
      routeId: f.target.id, jobId: second.id, jobStopId: randomUUID(), stopSequence: 1001 });
    await db.getRepository(Job).update(f.ownJob.id, { assignedRouteId: f.route.id, status: 'assigned' });
    optimizerSuccess();
    const moved = await service().moveStopToRoute(f.route.id, {
      jobId: f.ownJob.id, targetRouteId: f.target.id, targetSequence: 2,
    }, f.own);
    expect(moved.targetRoute.jobIds).toEqual([first.id, f.ownJob.id, second.id]);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Stop).findOneByOrFail({ id: firstStop.id }))
        .toMatchObject({ routeId: f.target.id, stopSequence: 1 });
      expect(await fresh.getRepository(Stop).findOneByOrFail({ id: f.stop.id }))
        .toMatchObject({ routeId: f.target.id, stopSequence: 2 });
      expect(await fresh.getRepository(Stop).findOneByOrFail({ id: secondStop.id }))
        .toMatchObject({ routeId: f.target.id, stopSequence: 3 });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id }))
        .toMatchObject({ assignedRouteId: f.target.id });
    } finally { await fresh.destroy(); }
  });

  it.each(['source', 'target'].flatMap(side => ['vehicleId', 'jobIds'].map(field => [side, field])))
  ('rejects move with foreign %s %s before changing either route', async (side, field) => {
    const f = await moveFixture(); const affected = side === 'source' ? f.route : f.target;
    const next = field === 'vehicleId' ? f.other.id : [...affected.jobIds, f.otherJob.id];
    await db.getRepository(Route).update(affected.id, { [field]: next });
    const beforeSource = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    const beforeTarget = await db.getRepository(Route).findOneByOrFail({ id: f.target.id });
    optimizerPost.mockClear();
    await expect(service().moveStopToRoute(f.route.id, { jobId: f.ownJob.id, targetRouteId: f.target.id }, f.own))
      .rejects.toThrow(/not found/i);
    expect(optimizerPost).not.toHaveBeenCalled();
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeSource);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.target.id })).toEqual(beforeTarget);
    expect(await db.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).toEqual(f.stop);
    for (const routeId of [f.route.id, f.target.id]) {
      expect(await db.getRepository(Version).countBy({ routeId })).toBe(0);
      expect(await db.getRepository(Event).countBy({ routeId })).toBe(0);
    }
  });

  it('rejects foreign job reorder through actual HTTP without disclosing coordinates', async () => {
    const f = await fixture();
    await db.getRepository(Job).update(f.otherJob.id, { deliveryLocation: { lat: 51.123456, lng: -111.654321 } });
    await db.getRepository(Route).update(f.route.id, { jobIds: [f.otherJob.id] });
    const token = await session(await identity(f.own.organizationId));
    const response = await request(app.getHttpServer()).patch(`/api/dispatch/routes/${f.route.id}/reorder`)
      .auth(token, { type: 'bearer' }).send({ newJobOrder: [f.otherJob.id] }).expect(404);
    expect(JSON.stringify(response.body)).not.toContain('51.123456');
    expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).polyline).toBeNull();
  });

  function verifiedOptimizerData(payload: any) {
    return {
      routes: [{ vehicle_id: payload.vehicles[0].id, ordered_stops: payload.stops.map((stop: any, i: number) => ({
        stop_id: stop.id, sequence: i + 1, eta: '2030-01-01T11:00:00Z',
      })), total_distance_m: 1000, total_duration_s: 600 }],
      warnings: [], unassigned_stop_ids: [], objective_used: 'distance',
      provenance: { matrix_mode: 'road_network', fallback_used: false },
    };
  }
  function optimizerSuccess() {
    optimizerPost.mockImplementationOnce(((_url: string, payload: any) => of({ data: verifiedOptimizerData(payload) })) as any);
  }

  it('does not start with an outstanding job omitted from the legacy manifest, but preserves skipped history', async () => {
    const f = await fixture();
    await db.getRepository(Route).update(f.route.id, { driverId: f.ownDriver.id, totalDurationMinutes:60 });
    await db.getRepository(Stop).save({organizationId:f.own.organizationId,routeId:f.route.id,
      jobId:f.ownJob.id,jobStopId:randomUUID(),stopSequence:2,status:'PENDING'});
    const stop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId, routeId: f.route.id,
      jobId: randomUUID(), jobStopId: randomUUID(), stopSequence: 1, status: 'PENDING' });
    await expect(service().startRoute(f.route.id, f.own)).rejects.toThrow('ROUTE_STOP_JOB_SET_CHANGED');
    await db.getRepository(Stop).update(stop.id, { status: 'SKIPPED' });
    await expect(service().startRoute(f.route.id, f.own)).resolves.toMatchObject({ status: 'in_progress' });
  });

  it.each(['single', 'global', 'assign', 'start', 'publish-version'] as const)(
    'refuses %s for a legacy unconfirmed job even with verified road evidence', async (action) => {
      const f = await fixture();
      await db.getRepository(Job).update(f.ownJob.id, { cargoConfirmation: null });
      await db.getRepository(Route).update(f.route.id, { driverId: f.ownDriver.id });
      const before = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      if (action === 'single' || action === 'global') optimizerSuccess();
      const svc = service();
      const ids = [f.ownJob.id];
      const operation = action === 'single' ? svc.create({vehicleId: f.first.id, jobIds: ids}, f.own) :
        action === 'global' ? svc.createGlobalRoutes({vehicleIds: [f.first.id], jobIds: ids}, f.own) :
        action === 'assign' ? svc.assignDriver(f.route.id, f.ownDriver.id, f.own) :
        action === 'start' ? svc.startRoute(f.route.id, f.own) :
        svc.publishRouteVersion(f.route.id, (await versionFixture(f, {route: {jobIds: ids}})).approved.id, f.own);
      await expect(operation).rejects.toMatchObject({response: {code: 'CARGO_CONFIRMATION_REQUIRED'}});
      expect(await db.getRepository(Route).findOneByOrFail({id: f.route.id})).toEqual(before);
      expect(await db.getRepository(Route).countBy({organizationId: f.own.organizationId})).toBe(1);
      expect(await db.getRepository(Job).findOneByOrFail({id: f.ownJob.id})).toMatchObject({assignedRouteId: null, status: 'pending'});
    });

  it.each(['reorder', 'move'] as const)(
    'rejects %s when a routing-critical job edit commits during optimizer latency', async (mode) => {
      const f = await moveFixture();
      const pending = new Subject<any>();
      optimizerPost.mockClear();
      optimizerPost.mockImplementationOnce(() => pending);
      const original = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const operation = mode === 'reorder'
        ? service().reorderStops(f.route.id, [f.ownJob.id], f.own)
        : service().moveStopToRoute(f.route.id,
          { jobId: f.ownJob.id, targetRouteId: f.target.id }, f.own);
      await vi.waitFor(() => expect(optimizerPost).toHaveBeenCalledTimes(1));
      const payload = optimizerPost.mock.lastCall?.[1];
      await db.getRepository(Job).update(f.ownJob.id, { deliveryLocation: { lat: 30, lng: 40 } });
      pending.next({ data: verifiedOptimizerData(payload) });
      pending.complete();
      await expect(operation).rejects.toThrow('ROUTE_OPTIMIZER_INPUT_CHANGED');
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(original);
        expect((await fresh.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).routeId).toBe(f.route.id);
        expect((await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).deliveryLocation)
          .toEqual({ lat: 30, lng: 40 });
        expect(await fresh.getRepository(Version).countBy({ organizationId: f.own.organizationId })).toBe(0);
        expect(await fresh.getRepository(Event).countBy({ organizationId: f.own.organizationId })).toBe(0);
      } finally { await fresh.destroy(); }
    },
  );

  it.each(['reorder', 'move'])('persists valid HTTP %s with fresh-session and independent connection readback', async mode => {
    const f = await moveFixture(); const principal = await identity(f.own.organizationId);
    const token = await session(principal); optimizerSuccess();
    if (mode === 'reorder') {
      await request(app.getHttpServer()).patch(`/api/dispatch/routes/${f.route.id}/reorder`)
        .auth(token, { type: 'bearer' }).send({ newJobOrder: [f.ownJob.id] }).expect(200);
    } else {
      await request(app.getHttpServer()).post(`/api/dispatch/routes/${f.route.id}/move-stop`)
        .auth(token, { type: 'bearer' }).send({ jobId: f.ownJob.id, targetRouteId: f.target.id, targetSequence: 1 }).expect(201);
    }
    const destination = mode === 'reorder' ? f.route.id : f.target.id;
    const nextToken = await session(principal); expect(nextToken).not.toBe(token);
    const read = await request(app.getHttpServer()).get(`/api/dispatch/routes/${destination}`)
      .auth(nextToken, { type: 'bearer' }).expect(200);
    expect(Number(read.body.route.totalDistanceKm)).toBe(1);
    expect(read.body.route).toMatchObject({ jobIds: [f.ownJob.id], jobCount: 1,
      polyline: { type: 'LineString', coordinates: [[4, 3]] } });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: destination })).jobIds).toEqual([f.ownJob.id]);
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).routeId).toBe(destination);
      if (mode === 'move') {
        expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).jobIds).toEqual([]);
        expect((await fresh.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).assignedRouteId).toBe(destination);
      }
    } finally { await fresh.destroy(); }
  });

  it('rejects a move when target optimization falls back without changing either route', async () => {
    const f = await moveFixture();
    const beforeSource = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    const beforeTarget = await db.getRepository(Route).findOneByOrFail({ id: f.target.id });
    await expect(service().moveStopToRoute(f.route.id, {
      jobId: f.ownJob.id, targetRouteId: f.target.id,
    }, f.own)).rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeSource);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.target.id })).toEqual(beforeTarget);
    expect(await db.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).toMatchObject({ routeId: f.route.id });
    expect(await db.getRepository(Job).findOneByOrFail({ id: f.ownJob.id })).toMatchObject({ assignedRouteId: null });
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
    expect(await db.getRepository(Version).countBy({ routeId: f.target.id })).toBe(0);
  });

  it.each(['vehicle', 'job'])('scoped optimizer reload rejects foreign %s instead of returning fallback', async field => {
    const f = await fixture(); optimizerPost.mockClear();
    await expect(service().callRoutingService(field === 'vehicle' ? f.other.id : f.first.id,
      [field === 'job' ? f.otherJob.id : f.ownJob.id], 'distance', f.own.organizationId)).rejects.toThrow(/not found/i);
    expect(optimizerPost).not.toHaveBeenCalled();
  });

  it('scoped geometry reload rejects foreign coordinates', async () => {
    const f = await fixture();
    await db.getRepository(Job).update(f.otherJob.id, { deliveryLocation: { lat: 51.123456, lng: -111.654321 } });
    await expect(service().generatePolyline([f.otherJob.id], {}, f.own.organizationId)).rejects.toThrow(/not found/i);
  });

  it('rejects simulated fallback for an owned plan without changing route or versions', async () => {
    const f = await fixture();
    await expect(service().reorderStops(f.route.id, [f.ownJob.id], f.own))
      .rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(f.route);
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
  });

  it('rejects duplicate-job fallback without changing the existing route', async () => {
    const f = await fixture(); const order = [f.ownJob.id, f.ownJob.id];
    await db.getRepository(Route).update(f.route.id, { jobIds: order, jobCount: 2 });
    await expect(service().reorderStops(f.route.id, order, f.own))
      .rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
    expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).jobIds).toEqual(order);
    expect(await db.getRepository(Version).countBy({ routeId: f.route.id })).toBe(0);
  });

  it('keeps empty owned route reorder without an optimizer request', async () => {
    const f = await fixture(); await db.getRepository(Route).update(f.route.id, { jobIds: [], jobCount: 0 });
    optimizerPost.mockClear();
    const route = await service().reorderStops(f.route.id, [], f.own);
    expect(route).toMatchObject({ jobIds: [], jobCount: 0, polyline: null, totalDistanceKm: 0 });
    expect(optimizerPost).not.toHaveBeenCalled();
  });
});
