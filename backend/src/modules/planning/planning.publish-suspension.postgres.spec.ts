import { randomUUID } from 'node:crypto';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Plan publication service-off boundary with PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_plan_publish_off';
  const warning = { type: 'OPTIMIZER_PROVENANCE', matrixMode: 'road_network', fallbackUsed: false };
  let db: DataSource;
  let entities: any[];
  let Organization: any; let ServiceAccess: any;
  let RoutePlan: any; let RoutePlanGroup: any; let RoutePlanStop: any;
  let Job: any; let Vehicle: any; let Route: any; let RouteRunStop: any; let RouteAssignment: any;
  let PlanningService: any;

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    ServiceAccess = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    RoutePlan = compiled('modules/planning/entities/route-plan.entity.js').RoutePlan;
    RoutePlanGroup = compiled('modules/planning/entities/route-plan-group.entity.js').RoutePlanGroup;
    RoutePlanStop = compiled('modules/planning/entities/route-plan-stop.entity.js').RoutePlanStop;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    RouteRunStop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    RouteAssignment = compiled('modules/dispatch/entities/route-assignment.entity.js').RouteAssignment;
    PlanningService = compiled('modules/planning/planning.service.js').PlanningService;
    const Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    const Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    const Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    entities = [Organization, ServiceAccess, RoutePlan, RoutePlanGroup, RoutePlanStop, Shift, Driver,
      Job, Customer, Vehicle, Route, RouteRunStop, RouteAssignment];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
  });

  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture(options: { organizationId?: string; vehicleId?: string; driverId?: string } = {}) {
    const organizationId = options.organizationId ?? randomUUID();
    if (!options.organizationId) await db.getRepository(Organization).save({ id: organizationId,
      name: 'Synthetic customer', slug: randomUUID() });
    const vehicle = options.vehicleId ? await db.getRepository(Vehicle).findOneByOrFail({id:options.vehicleId, organizationId})
      : await db.getRepository(Vehicle).save({ organizationId,
      make: 'Synthetic', model: 'Van', year: 2026, licensePlate: randomUUID().slice(0, 12) });
    const sourceStop = randomUUID();
    const job = await db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), organizationId),
      signaturePolicy: { id: 'optional', delivery: false },
      customerName: 'Synthetic planned job', status: 'pending',
      pickupAddress: '', deliveryAddress: '200 Test Street',
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T11:00:00Z') });
    const plan = await db.getRepository(RoutePlan).save({ organizationId,
      serviceDate: '2030-01-01', status: 'READY', objective: 'distance', warnings: [warning],
      metrics: { signatureInputs: { [job.id]: { id: 'optional', delivery: sourceStop } },
        cargoInputs: testCargoInputs([job.id], organizationId), vehicleShifts: {
        [vehicle.id]: {vehicleId: vehicle.id, driverId: options.driverId ?? null, shiftId: null, serviceTimezone: 'UTC', durationSeconds: 3600,
          start: '2030-01-01T08:00:00.000Z', end: '2030-01-01T16:00:00.000Z'},
      } } });
    const group = await db.getRepository(RoutePlanGroup).save({ routePlanId: plan.id,
      groupIndex: 1, label: 'Synthetic route', vehicleId: vehicle.id, driverId: options.driverId ?? null, totalDurationMinutes: 60 });
    const stop = await db.getRepository(RoutePlanStop).save({ routePlanId: plan.id,
      routePlanGroupId: group.id, jobId: job.id, jobStopId: sourceStop, stopSequence: 1 });
    const service = new PlanningService(
      db.getRepository(RoutePlan), db.getRepository(RoutePlanGroup), db.getRepository(RoutePlanStop),
      db.getRepository(Job), {} as any, db.getRepository(Vehicle), {} as any, {} as any,
      db.getRepository(Route), db.getRepository(RouteRunStop), db.getRepository(RouteAssignment),
      db, {} as any, { get: () => undefined } as any, { record: vi.fn() } as any,
    );
    vi.spyOn(service, 'getRoutePlan').mockImplementation(async () => ({
      routePlan: await db.getRepository(RoutePlan).findOneByOrFail({ id: plan.id }),
      groups: await db.getRepository(RoutePlanGroup).find({ where: { routePlanId: plan.id } }),
      stops: await db.getRepository(RoutePlanStop).find({ where: { routePlanId: plan.id } }),
    }));
    vi.spyOn(service, 'buildPublishReadiness').mockResolvedValue({ ready: true });
    return { organizationId, vehicle, job, plan, service };
  }

  async function freshState(f: Awaited<ReturnType<typeof fixture>>) {
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      return {
        plan: await fresh.getRepository(RoutePlan).findOneByOrFail({ id: f.plan.id }),
        job: await fresh.getRepository(Job).findOneByOrFail({ id: f.job.id }),
        routes: await fresh.getRepository(Route).find({ where: { organizationId: f.organizationId } }),
        stops: await fresh.getRepository(RouteRunStop).find({ where: { organizationId: f.organizationId } }),
        assignments: await fresh.getRepository(RouteAssignment).find({ where: { organizationId: f.organizationId } }),
      };
    } finally {
      await fresh.destroy();
    }
  }

  it('waits for suspension and leaves every operational record unchanged', async () => {
    const f = await fixture();
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.getRepository(Organization).findOne({
        where: { id: f.organizationId }, lock: { mode: 'pessimistic_write' },
      });
      let settled = false;
      const publication = f.service.publish(f.plan.id, { userId: randomUUID(), organizationId: f.organizationId })
        .finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      await runner.manager.getRepository(ServiceAccess).save({ organizationId: f.organizationId,
        status: 'suspended', version: 1, reason: 'Synthetic concurrent suspension', changedAt: new Date() });
      await runner.commitTransaction();

      await expect(publication).rejects.toThrow('Customer service is unavailable');
      const state = await freshState(f);
      expect(state.plan.status).toBe('READY');
      expect(state.job).toMatchObject({ status: 'pending', assignedRouteId: null });
      expect(state.routes).toHaveLength(0);
      expect(state.stops).toHaveLength(0);
      expect(state.assignments).toHaveLength(0);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('rolls back route creation if a later stop insert fails', async () => {
    const f = await fixture();
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_publish_stop() RETURNS trigger AS $$
      BEGIN IF NEW.job_id = '${f.job.id}' THEN RAISE EXCEPTION 'synthetic stop insert failure';
      END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_publish_stop BEFORE INSERT ON "${schema}"."route_run_stops"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_publish_stop()`);
    try {
      await expect(f.service.publish(f.plan.id, { userId: randomUUID(), organizationId: f.organizationId }))
        .rejects.toThrow('synthetic stop insert failure');
      const state = await freshState(f);
      expect(state.plan.status).toBe('READY');
      expect(state.job).toMatchObject({ status: 'pending', assignedRouteId: null });
      expect(state.routes).toHaveLength(0);
      expect(state.stops).toHaveLength(0);
      expect(state.assignments).toHaveLength(0);
    } finally {
      await db.query(`DROP TRIGGER reject_publish_stop ON "${schema}"."route_run_stops"`);
      await db.query(`DROP FUNCTION "${schema}".reject_publish_stop()`);
    }
  });

  it('rechecks a confirmed load changed while publication waits for the job lock', async () => {
    const f = await fixture();
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const changed = confirmedTestJob(f.job.id, f.organizationId, { quantity: 2 });
      await runner.manager.getRepository(Job).update(f.job.id, { quantity: 2, cargoConfirmation: changed.cargoConfirmation });
      let settled = false;
      const publish = f.service.publish(f.plan.id, {userId: randomUUID(), organizationId: f.organizationId})
        .finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      await runner.commitTransaction();
      await expect(publish).rejects.toMatchObject({response: {code: 'CARGO_REOPTIMIZATION_REQUIRED'}});
      const state = await freshState(f);
      expect(state.plan.status).toBe('READY');
      expect(state.routes).toHaveLength(0);
      expect(state.assignments).toHaveLength(0);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('publishes all related records atomically for an active customer', async () => {
    const f = await fixture();
    const published = await f.service.publish(f.plan.id, { userId: randomUUID(), organizationId: f.organizationId });
    expect(published.routeRuns).toHaveLength(1);
    const state = await freshState(f);
    expect(state.plan.status).toBe('PUBLISHED');
    expect(state.routes).toHaveLength(1);
    expect(state.stops).toMatchObject([{ routeId: state.routes[0].id, jobId: f.job.id }]);
    expect(state.assignments).toMatchObject([{ routeId: state.routes[0].id }]);
    expect(state.job).toMatchObject({ status: 'scheduled', assignedRouteId: state.routes[0].id });
  });

  it.each(['driver', 'vehicle'])('allows exactly one of two competing publications sharing a %s', async resource => {
    const driver = randomUUID();
    const one = await fixture({driverId:driver});
    const two = await fixture({organizationId:one.organizationId,
      vehicleId:resource === 'vehicle' ? one.vehicle.id : undefined, driverId:resource === 'driver' ? driver : randomUUID()});
    // Both plans, jobs and the nonshared resource are different. Hold the same
    // physical organization's row until both write transactions are waiting.
    const blocker = db.createQueryRunner();
    await blocker.connect(); await blocker.startTransaction();
    let requests: Promise<PromiseSettledResult<any>[]> | undefined;
    try {
      const [{pid}] = await blocker.query('SELECT pg_backend_pid() as pid');
      await blocker.manager.getRepository(Organization).findOne({where:{id:one.organizationId},lock:{mode:'pessimistic_read'}});
      requests = Promise.allSettled([one,two].map(f=>f.service.publish(f.plan.id,{organizationId:one.organizationId})));
      let waiting = 0;
      for (let attempt=0; attempt<100 && waiting<2; attempt++) {
        const [row] = await db.query(`WITH RECURSIVE waiters(pid) AS (
          SELECT $1::int UNION SELECT a.pid FROM pg_stat_activity a
          JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*) - 1 AS n FROM waiters`,[pid]);
        waiting=Number(row.n);
        if(waiting<2) await new Promise(r=>setTimeout(r,15));
      }
      expect(waiting).toBe(2);
      await blocker.commitTransaction();
      const results=await requests;
      expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
      expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{response:{code:'RESOURCE_ALREADY_BOOKED'}}});
      const winner=results[0].status==='fulfilled'?one:two, loser=winner===one?two:one;
      const state=await freshState(loser);
      expect(state.routes).toHaveLength(1); expect(state.stops).toHaveLength(1);expect(state.assignments).toHaveLength(1);
      expect(state.routes[0].jobIds).toEqual([winner.job.id]);expect(state.job.assignedRouteId).toBeNull();expect(state.plan.status).toBe('READY');
    } finally {
      if(blocker.isTransactionActive) await blocker.rollbackTransaction();
      await blocker.release(); if(requests) await requests;
    }
  });

  it.each([0,1])('compares a previous overnight booking at the return instant plus %i seconds',async excess=>{
    const f=await fixture();
    const seconds=9*3600+excess;
    await db.getRepository(Route).save({organizationId:f.organizationId, vehicleId:f.vehicle.id, jobIds:[], jobCount:1,
      status:'assigned',workflowStatus:'ready_for_dispatch',plannedStart:new Date('2029-12-31T23:00:00Z'),totalDurationMinutes:540,
      routeData:{solvedDurationSeconds:seconds}});
    const result=f.service.publish(f.plan.id,{organizationId:f.organizationId});
    if(excess) await expect(result).rejects.toMatchObject({response:{code:'RESOURCE_ALREADY_BOOKED'}});
    else await expect(result).resolves.toMatchObject({routeRuns:[{routeData:{solvedDurationSeconds:3600}}]});
    const state=await freshState(f);expect(state.routes.length).toBe(excess?1:2);expect(state.plan.status).toBe(excess?'READY':'PUBLISHED');
  });

  it('refuses an old daylight solve after a different driver reserves the truck across midnight', async()=>{
    const f=await fixture();
    const driver=await db.getRepository('Driver').save({organizationId:f.organizationId,firstName:'Synthetic',lastName:'Overnight',
      email:randomUUID()+'@example.invalid',phone:'5550100',licenseNumber:randomUUID(),licenseExpiryDate:'2031-01-01'});
    await db.getRepository('Shift').save({driverId:driver.id,vehicleId:f.vehicle.id,shiftDate:'2029-12-31',status:'scheduled',
      scheduledStart:new Date('2029-12-31T23:00Z'),scheduledEnd:new Date('2030-01-01T10:00Z')});
    // The preflight is intentionally stale in this fixture: the guarded write
    // itself must see the newly committed overnight roster through TypeORM.
    await expect(f.service.publish(f.plan.id,{organizationId:f.organizationId})).rejects.toThrow(/shifts changed/i);
    const state=await freshState(f);
    expect(state.plan.status).toBe('READY');expect(state.job.assignedRouteId).toBeNull();
    expect(state.routes).toHaveLength(0);expect(state.stops).toHaveLength(0);expect(state.assignments).toHaveLength(0);
  });
});
