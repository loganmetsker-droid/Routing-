import { randomUUID } from 'node:crypto';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('legacy reroute service-off boundary with PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_reroute_service_off';
  const verifiedRouteData = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };
  const config = { get: (key: string, fallback?: unknown) => {
    if (key === 'ROUTING_SERVICE_URL') return 'http://127.0.0.1:1';
    if (key === 'DISPATCH_EVENT_RETENTION_DAYS') return '0';
    return fallback;
  } };
  let db: DataSource;
  let entities: any[];
  let Route: any; let Vehicle: any; let Driver: any; let Shift: any; let Job: any; let Customer: any;
  let Version: any; let Event: any; let Reroute: any; let Stop: any; let StopEvent: any;
  let Organization: any; let Access: any; let AppUser: any;
  let DispatchService: any;

  function newService() {
    const repo = (entity: any) => db.getRepository(entity);
    const presentation = new (compiled('modules/dispatch/services/dispatch-presentation.service.js').DispatchPresentationService)();
    const events = new (compiled('modules/dispatch/services/dispatch-events.service.js').DispatchEventsService)(repo(Event), config);
    const versions = new (compiled('modules/dispatch/services/route-versioning.service.js').RouteVersioningService)(repo(Route), repo(Version), events, presentation);
    const optimizer = new (compiled('modules/dispatch/services/dispatch-optimizer-state.service.js').DispatchOptimizerStateService)(repo(Event), events);
    const gateway = { emitRouteUpdated: vi.fn(), emitRouteCreated: vi.fn() };
    const service = new DispatchService(repo(Route), repo(Vehicle), repo(Driver), repo(Job), repo(Reroute),
      repo(Event), repo(Version), { post: vi.fn() }, config, gateway, {}, events, presentation, versions,
      optimizer, repo(Stop));
    return { service, gateway };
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
    StopEvent = compiled('modules/dispatch/entities/stop-event.entity.js').StopEvent;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    AppUser = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    DispatchService = compiled('modules/dispatch/dispatch.service.js').DispatchService;
    entities = [Route, Vehicle, Driver, Shift, Job, Customer, Version, Event, Reroute,
      Stop, StopEvent, Organization, Access, AppUser];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await db.synchronize();
  });
  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  async function fixture(status: 'planned' | 'in_progress' = 'in_progress') {
    const organizationId = randomUUID();
    await db.getRepository(Organization).save({ id: organizationId, name: 'Synthetic reroute customer',
      slug: `reroute-${organizationId}` });
    const vehicle = await db.getRepository(Vehicle).save({ organizationId, make: 'Synthetic', model: 'Reroute',
      year: 2026, licensePlate: randomUUID().slice(0, 18), currentLocation: { lat: 1, lng: 2 } });
    const job = await db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), organizationId), customerName: 'Synthetic customer',
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      deliveryLocation: { lat: 3, lng: 4 },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T12:00:00Z') });
    const route = await db.getRepository(Route).save({ organizationId, vehicleId: vehicle.id,
      jobIds: [job.id], jobCount: 1, status, routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs([job.id], organizationId) } });
    await db.getRepository(Job).update(job.id, { assignedRouteId: route.id,
      status: status === 'in_progress' ? 'in_progress' : 'assigned' });
    const actor = { organizationId, userId: randomUUID(), email: 'dispatcher@example.test', roles: ['DISPATCHER'] };
    await db.getRepository(AppUser).save({ id: actor.userId,
      email: `dispatcher+${actor.userId}@example.test`, displayName: 'Synthetic Dispatcher' });
    return { organizationId, vehicle, job, route, actor };
  }

  async function requestFor(f: Awaited<ReturnType<typeof fixture>>, status: 'requested' | 'approved') {
    return db.getRepository(Reroute).save({ organizationId: f.organizationId, routeId: f.route.id,
      exceptionCategory: 'traffic_delay', action: 'hold_stop', status, reason: 'Synthetic reroute request',
      requestPayload: { jobId: f.job.id } });
  }

  async function freshState(f: Awaited<ReturnType<typeof fixture>>, requestId?: string) {
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      return {
        route: await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }),
        job: await fresh.getRepository(Job).findOneByOrFail({ id: f.job.id }),
        request: requestId ? await fresh.getRepository(Reroute).findOneByOrFail({ id: requestId }) : null,
        requestCount: await fresh.getRepository(Reroute).countBy({ routeId: f.route.id }),
        versionCount: await fresh.getRepository(Version).countBy({ routeId: f.route.id }),
        eventCount: await fresh.getRepository(Event).countBy({ routeId: f.route.id }),
      };
    } finally { await fresh.destroy(); }
  }

  it.each(['preview', 'request', 'approve', 'reject', 'apply'] as const)(
    'denies suspension-first %s without route, request, job, version, event or gateway writes', async (action) => {
      const f = await fixture();
      const priorRequest = action === 'approve' || action === 'reject' || action === 'apply'
        ? await requestFor(f, action === 'apply' ? 'approved' : 'requested') : null;
      const before = await freshState(f, priorRequest?.id);
      await db.getRepository(Access).save({ organizationId: f.organizationId, status: 'suspended', version: 1 });
      const { service, gateway } = newService();
      const operation = action === 'preview' ? service.previewReroute(f.route.id, 'hold_stop', { jobId: f.job.id }, f.actor)
        : action === 'request' ? service.requestReroute(f.route.id, { action: 'hold_stop',
          exceptionCategory: 'traffic_delay', reason: 'Synthetic reroute', requestPayload: { jobId: f.job.id } }, f.actor)
        : action === 'approve' ? service.approveReroute(f.route.id, priorRequest!.id, {}, f.actor)
        : action === 'reject' ? service.rejectReroute(f.route.id, priorRequest!.id, {}, f.actor)
        : service.applyReroute(f.route.id, priorRequest!.id, {}, f.actor);
      await expect(operation).rejects.toThrow('Customer service is unavailable');
      const after = await freshState(f, priorRequest?.id);
      expect(after).toEqual(before);
      expect(gateway.emitRouteUpdated).not.toHaveBeenCalled();
      expect(gateway.emitRouteCreated).not.toHaveBeenCalled();
    },
  );

  it.each(['preview', 'request', 'approve', 'reject', 'apply'] as const)(
    'makes an in-flight %s wait for suspension and leave no customer mutation', async (action) => {
      const f = await fixture();
      const priorRequest = action === 'approve' || action === 'reject' || action === 'apply'
        ? await requestFor(f, action === 'apply' ? 'approved' : 'requested') : null;
      const before = await freshState(f, priorRequest?.id);
      const writer = db.createQueryRunner();
      await writer.connect();
      await writer.startTransaction();
      try {
        await writer.manager.getRepository(Organization).findOne({
          where: { id: f.organizationId }, lock: { mode: 'pessimistic_write' },
        });
        const { service, gateway } = newService();
        const operation = action === 'preview' ? service.previewReroute(f.route.id, 'hold_stop', { jobId: f.job.id }, f.actor)
          : action === 'request' ? service.requestReroute(f.route.id, { action: 'hold_stop',
            exceptionCategory: 'traffic_delay', reason: 'Synthetic reroute', requestPayload: { jobId: f.job.id } }, f.actor)
          : action === 'approve' ? service.approveReroute(f.route.id, priorRequest!.id, {}, f.actor)
          : action === 'reject' ? service.rejectReroute(f.route.id, priorRequest!.id, {}, f.actor)
          : service.applyReroute(f.route.id, priorRequest!.id, {}, f.actor);
        expect(await Promise.race([
          operation.then(() => 'settled', () => 'settled'),
          new Promise((resolve) => setTimeout(() => resolve('waiting'), 60)),
        ])).toBe('waiting');
        await writer.manager.getRepository(Access).save({ organizationId: f.organizationId,
          status: 'suspended', version: 1 });
        await writer.commitTransaction();
        await expect(operation).rejects.toThrow('Customer service is unavailable');
        expect(await freshState(f, priorRequest?.id)).toEqual(before);
        expect(gateway.emitRouteUpdated).not.toHaveBeenCalled();
        expect(gateway.emitRouteCreated).not.toHaveBeenCalled();
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        await writer.release();
      }
    },
  );

  it('denies a suspended apply before looking up a missing request', async () => {
    const f = await fixture();
    await db.getRepository(Access).save({ organizationId: f.organizationId, status: 'suspended', version: 1 });
    const before = await freshState(f);
    const { service, gateway } = newService();
    await expect(service.applyReroute(f.route.id, randomUUID(), {}, f.actor))
      .rejects.toThrow('Customer service is unavailable');
    expect(await freshState(f)).toEqual(before);
    expect(gateway.emitRouteUpdated).not.toHaveBeenCalled();
  });

  it.each(['approve', 'reject', 'apply'] as const)(
    'does not expose or change a foreign %s request', async (action) => {
      const own = await fixture();
      const foreign = await fixture();
      const foreignRequest = await requestFor(foreign, action === 'apply' ? 'approved' : 'requested');
      const ownBefore = await freshState(own);
      const foreignBefore = await freshState(foreign, foreignRequest.id);
      const { service, gateway } = newService();
      const operation = action === 'approve'
        ? service.approveReroute(own.route.id, foreignRequest.id, {}, own.actor)
        : action === 'reject'
        ? service.rejectReroute(own.route.id, foreignRequest.id, {}, own.actor)
        : service.applyReroute(own.route.id, foreignRequest.id, {}, own.actor);
      await expect(operation).rejects.toThrow('not found for route');
      expect(await freshState(own)).toEqual(ownBefore);
      expect(await freshState(foreign, foreignRequest.id)).toEqual(foreignBefore);
      expect(gateway.emitRouteUpdated).not.toHaveBeenCalled();
    },
  );

  it('treats a foreign target as unavailable without moving its work', async () => {
    const own = await fixture();
    const foreign = await fixture();
    const { service, gateway } = newService();
    const preview = await service.previewReroute(own.route.id, 'reassign_stop_to_route', {
      jobId: own.job.id, targetRouteId: foreign.route.id,
    }, own.actor);
    expect(preview.constraintDiagnostics.reasonCodes).toContain('TARGET_ROUTE_NOT_FOUND');
    const request = await service.requestReroute(own.route.id, { action: 'reassign_stop_to_route',
      exceptionCategory: 'traffic_delay', reason: 'Synthetic foreign target',
      requestPayload: { jobId: own.job.id, targetRouteId: foreign.route.id } }, own.actor);
    expect(request.plannerDiagnostics.advancedConstraints.reasonCodes).toContain('TARGET_ROUTE_NOT_FOUND');
    await service.approveReroute(own.route.id, request.id, {}, own.actor);
    const ownBefore = await freshState(own, request.id);
    const foreignBefore = await freshState(foreign);
    await expect(service.applyReroute(own.route.id, request.id, {}, own.actor))
      .rejects.toThrow(`Route ${foreign.route.id} not found`);
    expect(await freshState(own, request.id)).toEqual(ownBefore);
    expect(await freshState(foreign)).toEqual(foreignBefore);
    expect(gateway.emitRouteUpdated).toHaveBeenCalledTimes(2);
  });

  it('preserves an active in-progress request, approval and apply with fresh readback', async () => {
    const f = await fixture();
    const { service, gateway } = newService();
    const requested = await service.requestReroute(f.route.id, { action: 'hold_stop',
      exceptionCategory: 'traffic_delay', reason: 'Synthetic reroute', requestPayload: { jobId: f.job.id } }, f.actor);
    await service.approveReroute(f.route.id, requested.id, {}, f.actor);
    const applied = await service.applyReroute(f.route.id, requested.id, {}, f.actor);
    expect(applied.status).toBe('applied');
    const fresh = await freshState(f, requested.id);
    expect(fresh.route).toMatchObject({ status: 'in_progress', jobIds: [f.job.id],
      routeData: { reroute_state: 'applied' } });
    expect(fresh.request?.status).toBe('applied');
    expect(fresh.job).toMatchObject({ assignedRouteId: f.route.id, status: 'in_progress' });
    expect(fresh.eventCount).toBeGreaterThanOrEqual(3);
    const versions = await db.getRepository(Version).find({ where: { routeId: f.route.id },
      order: { versionNumber: 'ASC' } });
    expect(versions.map((version: any) => version.status)).toEqual(['PUBLISHED', 'DRAFT']);
    expect(versions[0].snapshot.routeData.data_quality).toBe('live');
    expect(versions[1].snapshot.routeData.data_quality).toBe('degraded');
    expect(gateway.emitRouteUpdated).toHaveBeenCalled();
    await expect(service.applyReroute(f.route.id, requested.id, {}, f.actor))
      .rejects.toThrow('Cannot apply reroute request in status applied');
    expect((await freshState(f, requested.id)).eventCount).toBe(fresh.eventCount);
  });

  it('moves all future stops with a job to a same-tenant route atomically', async () => {
    const f = await fixture();
    const target = await db.getRepository(Route).save({ organizationId: f.organizationId,
      vehicleId: f.vehicle.id, jobIds: [], jobCount: 0, status: 'planned', routeData: verifiedRouteData });
    const stops = await db.getRepository(Stop).save([1, 2].map((stopSequence) => ({
      organizationId: f.organizationId, routeId: f.route.id, jobId: f.job.id,
      jobStopId: randomUUID(), stopSequence,
    })));
    const { service, gateway } = newService();
    const requested = await service.requestReroute(f.route.id, { action: 'reassign_stop_to_route',
      exceptionCategory: 'traffic_delay', reason: 'Move future job', requestPayload: {
        jobId: f.job.id, targetRouteId: target.id,
      } }, f.actor);
    await service.approveReroute(f.route.id, requested.id, {}, f.actor);
    await service.applyReroute(f.route.id, requested.id, {}, f.actor);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).jobIds).toEqual([]);
      const changedTarget = await fresh.getRepository(Route).findOneByOrFail({ id: target.id });
      expect(changedTarget.jobIds).toEqual([f.job.id]);
      expect(changedTarget.routeData).toMatchObject({ data_quality: 'degraded',
        optimization_status: 'degraded' });
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: f.job.id })).assignedRouteId).toBe(target.id);
      expect((await fresh.getRepository(Stop).find({ where: { id: stops[0].id } }))[0]).toMatchObject({
        routeId: target.id, stopSequence: 1,
      });
      expect((await fresh.getRepository(Stop).find({ where: { id: stops[1].id } }))[0]).toMatchObject({
        routeId: target.id, stopSequence: 2,
      });
      expect((await fresh.getRepository(Reroute).findOneByOrFail({ id: requested.id })).status).toBe('applied');
    } finally { await fresh.destroy(); }
    expect(gateway.emitRouteUpdated).toHaveBeenCalledTimes(4);
    await expect(service.startRoute(target.id, f.actor)).rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
  });

  it.each([false, true])('moves an in-progress job only between distinct live vehicles (shared=%s)', async shared => {
    const f = await fixture();
    const vehicle = shared ? f.vehicle : await db.getRepository(Vehicle).save({organizationId:f.organizationId,
      make:'Synthetic',model:'Second truck',year:2026,licensePlate:randomUUID().slice(0,18),currentLocation:{lat:1,lng:2}});
    const target = await db.getRepository(Route).save({ organizationId: f.organizationId,
      vehicleId: vehicle.id, jobIds: [], jobCount: 0, status: 'in_progress',
      routeData: verifiedRouteData });
    const { service } = newService();
    const request = await service.requestReroute(f.route.id, { action: 'reassign_stop_to_route',
      exceptionCategory: 'traffic_delay', reason: 'Move to active route',
      requestPayload: { jobId: f.job.id, targetRouteId: target.id } }, f.actor);
    await service.approveReroute(f.route.id, request.id, {}, f.actor);
    if (shared) {
      await expect(service.applyReroute(f.route.id, request.id, {}, f.actor))
        .rejects.toMatchObject({response:{code:'RESOURCE_ALREADY_BOOKED'}});
      expect(await db.getRepository(Job).findOneByOrFail({id:f.job.id})).toMatchObject({assignedRouteId:f.route.id,status:'in_progress'});
      expect((await db.getRepository(Reroute).findOneByOrFail({id:request.id})).status).toBe('approved');
      return;
    }
    await service.applyReroute(f.route.id, request.id, {}, f.actor);
    expect(await db.getRepository(Job).findOneByOrFail({ id: f.job.id }))
      .toMatchObject({ assignedRouteId: target.id, status: 'in_progress' });
    expect((await db.getRepository(Route).findOneByOrFail({ id: target.id })).routeData)
      .toMatchObject({ data_quality: 'degraded', optimization_status: 'degraded' });
  });

  it('removes only future work and keeps route count, job and stop state aligned', async () => {
    const f = await fixture();
    const stops = await db.getRepository(Stop).save([1, 2].map((stopSequence) => ({
      organizationId: f.organizationId, routeId: f.route.id, jobId: f.job.id,
      jobStopId: randomUUID(), stopSequence, status: 'PENDING',
    })));
    const { service } = newService();
    const request = await service.requestReroute(f.route.id, { action: 'remove_stop',
      exceptionCategory: 'traffic_delay', reason: 'Remove future work',
      requestPayload: { jobId: f.job.id } }, f.actor);
    await service.approveReroute(f.route.id, request.id, {}, f.actor);
    await service.applyReroute(f.route.id, request.id, {}, f.actor);
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ jobIds: [], jobCount: 0 });
    expect(await db.getRepository(Job).findOneByOrFail({ id: f.job.id }))
      .toMatchObject({ status: 'pending', assignedRouteId: null });
    for (const stop of stops) {
      expect(await db.getRepository(StopEvent).find({ where: {
        routeRunStopId: stop.id, organizationId: f.organizationId,
      } })).toEqual([expect.objectContaining({ organizationId: f.organizationId,
        routeRunStopId: stop.id, eventType: 'SKIPPED', actorUserId: f.actor.userId,
        payload: expect.objectContaining({ action: 'remove_stop', requestId: request.id }) })]);
      expect(await db.getRepository(Stop).findOneByOrFail({ id: stop.id }))
        .toMatchObject({ status: 'SKIPPED', routeId: f.route.id,
          actualDeparture: expect.any(Date) });
    }
  });

  it('rolls back both the removed stop and its timeline event if apply cannot commit', async () => {
    const f = await fixture();
    const stop = await db.getRepository(Stop).save({ organizationId: f.organizationId,
      routeId: f.route.id, jobId: f.job.id, jobStopId: randomUUID(), stopSequence: 1,
      status: 'PENDING' });
    const { service, gateway } = newService();
    const request = await service.requestReroute(f.route.id, { action: 'remove_stop',
      exceptionCategory: 'traffic_delay', reason: 'Synthetic rollback check',
      requestPayload: { jobId: f.job.id } }, f.actor);
    await service.approveReroute(f.route.id, request.id, {}, f.actor);
    const before = await freshState(f, request.id);
    const stopBefore = await db.getRepository(Stop).findOneByOrFail({ id: stop.id });
    await db.query(`CREATE FUNCTION "${schema}".reject_synthetic_remove_stop_apply() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = '${f.route.id}'::uuid AND NEW.route_data ->> 'reroute_state' = 'applied' THEN
          RAISE EXCEPTION 'synthetic remove-stop persistence failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_synthetic_remove_stop_apply BEFORE UPDATE ON "${schema}".routes
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_synthetic_remove_stop_apply()`);
    try {
      await expect(service.applyReroute(f.route.id, request.id, {}, f.actor))
        .rejects.toThrow('synthetic remove-stop persistence failure');
      expect(await freshState(f, request.id)).toEqual(before);
      expect(await db.getRepository(Stop).findOneByOrFail({ id: stop.id })).toEqual(stopBefore);
      expect(await db.getRepository(StopEvent).countBy({ routeRunStopId: stop.id })).toBe(0);
      expect(gateway.emitRouteUpdated).toHaveBeenCalledTimes(2);
    } finally {
      await db.query(`DROP TRIGGER reject_synthetic_remove_stop_apply ON "${schema}".routes`);
      await db.query(`DROP FUNCTION "${schema}".reject_synthetic_remove_stop_apply()`);
    }
  });

  it('does not skip or emit a stop timeline event after customer suspension', async () => {
    const f = await fixture();
    const stop = await db.getRepository(Stop).save({ organizationId: f.organizationId,
      routeId: f.route.id, jobId: f.job.id, jobStopId: randomUUID(), stopSequence: 1,
      status: 'PENDING' });
    const request = await db.getRepository(Reroute).save({ organizationId: f.organizationId,
      routeId: f.route.id, status: 'approved', exceptionCategory: 'traffic_delay',
      action: 'remove_stop', reason: 'Synthetic service-off check',
      requestPayload: { jobId: f.job.id } });
    await db.getRepository(Access).save({ organizationId: f.organizationId,
      status: 'suspended', version: 1 });
    const before = await freshState(f, request.id);
    const stopBefore = await db.getRepository(Stop).findOneByOrFail({ id: stop.id });
    const { service, gateway } = newService();
    await expect(service.applyReroute(f.route.id, request.id, {}, f.actor))
      .rejects.toThrow('Customer service is unavailable');
    expect(await freshState(f, request.id)).toEqual(before);
    expect(await db.getRepository(Stop).findOneByOrFail({ id: stop.id })).toEqual(stopBefore);
    expect(await db.getRepository(StopEvent).countBy({ routeRunStopId: stop.id })).toBe(0);
    expect(gateway.emitRouteUpdated).not.toHaveBeenCalled();
  });

  it.each(['remove_stop', 'reassign_stop_to_route', 'split_route'] as const)(
    'does not revive a terminal job through %s', async (action) => {
      const f = await fixture();
      let selectedJobId = f.job.id;
      if (action === 'split_route') {
        const completed = await db.getRepository(Job).save({ organizationId: f.organizationId,
          customerName: 'Completed synthetic customer', pickupAddress: 'Synthetic pickup',
          deliveryAddress: 'Synthetic delivery', deliveryLocation: { lat: 5, lng: 6 },
          timeWindowStart: new Date('2030-01-01T10:00:00Z'),
          timeWindowEnd: new Date('2030-01-01T12:00:00Z'),
          assignedRouteId: f.route.id, status: 'completed' });
        selectedJobId = completed.id;
        await db.getRepository(Route).update(f.route.id, { jobIds: [f.job.id, completed.id], jobCount: 2 });
      } else {
        await db.getRepository(Job).update(f.job.id, { status: 'completed' });
      }
      const target = action === 'reassign_stop_to_route'
        ? await db.getRepository(Route).save({ organizationId: f.organizationId,
          vehicleId: f.vehicle.id, jobIds: [], jobCount: 0, status: 'planned',
          routeData: verifiedRouteData }) : null;
      const payload = action === 'split_route' ? { splitAtIndex: 1 }
        : action === 'reassign_stop_to_route' ? { jobId: selectedJobId, targetRouteId: target.id }
        : { jobId: selectedJobId };
      const { service, gateway } = newService();
      const request = await service.requestReroute(f.route.id, { action,
        exceptionCategory: 'traffic_delay', reason: 'Synthetic terminal job', requestPayload: payload }, f.actor);
      await service.approveReroute(f.route.id, request.id, {}, f.actor);
      const before = await freshState(f, request.id);
      await expect(service.applyReroute(f.route.id, request.id, {}, f.actor))
        .rejects.toThrow('Only active jobs can be moved or removed');
      expect(await freshState(f, request.id)).toEqual(before);
      expect((await db.getRepository(Job).findOneByOrFail({ id: selectedJobId })).status).toBe('completed');
      expect(gateway.emitRouteCreated).not.toHaveBeenCalled();
      expect(gateway.emitRouteUpdated).toHaveBeenCalledTimes(2);
    },
  );

  it('reorders future stops while preserving serviced stop sequence and rejecting a historical move', async () => {
    const f = await fixture();
    const addedJobs = await db.getRepository(Job).save([0, 1].map((index) => ({
      organizationId: f.organizationId, customerName: `Synthetic future ${index}`,
      pickupAddress: 'Synthetic pickup', deliveryAddress: 'Synthetic delivery',
      deliveryLocation: { lat: 5 + index, lng: 6 + index },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T12:00:00Z'),
      assignedRouteId: f.route.id, status: 'in_progress',
    })));
    await db.getRepository(Route).update(f.route.id, {
      jobIds: [f.job.id, ...addedJobs.map((job: any) => job.id)], jobCount: 3,
    });
    const stops = await db.getRepository(Stop).save([f.job.id, ...addedJobs.map((job: any) => job.id)]
      .map((jobId, index) => ({ organizationId: f.organizationId, routeId: f.route.id,
        jobId, jobStopId: randomUUID(), stopSequence: index + 1,
        status: index === 0 ? 'SERVICED' : 'PENDING' })));
    const { service } = newService();
    const order = [f.job.id, addedJobs[1].id, addedJobs[0].id];
    const request = await service.requestReroute(f.route.id, { action: 'reorder_stops',
      exceptionCategory: 'traffic_delay', reason: 'Reorder future work',
      requestPayload: { newJobOrder: order } }, f.actor);
    await service.approveReroute(f.route.id, request.id, {}, f.actor);
    await service.applyReroute(f.route.id, request.id, {}, f.actor);
    const reloaded = await db.getRepository(Stop).find({ where: { routeId: f.route.id },
      order: { stopSequence: 'ASC' } });
    expect(reloaded.map((stop: any) => [stop.id, stop.stopSequence])).toEqual([
      [stops[0].id, 1], [stops[2].id, 2], [stops[1].id, 3],
    ]);
    const changedRoute = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    expect(changedRoute.jobIds).toEqual(order);

    const forbiddenOrder = [addedJobs[0].id, f.job.id, addedJobs[1].id];
    const request2 = await service.requestReroute(f.route.id, { action: 'reorder_stops',
      exceptionCategory: 'traffic_delay', reason: 'Attempt historical reorder',
      requestPayload: { newJobOrder: forbiddenOrder } }, f.actor);
    await service.approveReroute(f.route.id, request2.id, {}, f.actor);
    const before = await freshState(f, request2.id);
    await expect(service.applyReroute(f.route.id, request2.id, {}, f.actor))
      .rejects.toThrow('Cannot reorder already serviced route stops');
    expect(await freshState(f, request2.id)).toEqual(before);
    expect((await db.getRepository(Stop).find({ where: { routeId: f.route.id },
      order: { stopSequence: 'ASC' } })).map((stop: any) => [stop.id, stop.stopSequence]))
      .toEqual([[stops[0].id, 1], [stops[2].id, 2], [stops[1].id, 3]]);
  });

  it('splits future jobs and their stops without orphaning either route', async () => {
    const f = await fixture();
    const secondJob = await db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), f.organizationId),
      customerName: 'Second synthetic customer', pickupAddress: 'Synthetic pickup',
      deliveryAddress: 'Synthetic delivery', deliveryLocation: { lat: 5, lng: 6 },
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T12:00:00Z'), assignedRouteId: f.route.id,
      status: 'in_progress' });
    await db.getRepository(Route).update(f.route.id, { jobIds: [f.job.id, secondJob.id], jobCount: 2,
      routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs([f.job.id, secondJob.id], f.organizationId) } });
    const stops = await db.getRepository(Stop).save([f.job.id, secondJob.id].map((jobId, index) => ({
      organizationId: f.organizationId, routeId: f.route.id, jobId, jobStopId: randomUUID(),
      stopSequence: index + 1,
    })));
    const { service, gateway } = newService();
    const requested = await service.requestReroute(f.route.id, { action: 'split_route',
      exceptionCategory: 'traffic_delay', reason: 'Split future route', requestPayload: {
        splitAtIndex: 1,
      } }, f.actor);
    await service.approveReroute(f.route.id, requested.id, {}, f.actor);
    await service.applyReroute(f.route.id, requested.id, {}, f.actor);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const parent = await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const childId = parent.routeData.split_route_child_route_id;
      const child = await fresh.getRepository(Route).findOneByOrFail({ id: childId });
      expect(parent.jobIds).toEqual([f.job.id]);
      expect(child).toMatchObject({ organizationId: f.organizationId, jobIds: [secondJob.id],
        routeData: { pending_reroute_request_id: null } });
      expect(child.routeData.route_version).toBeUndefined();
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: secondJob.id })).assignedRouteId).toBe(childId);
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: stops[0].id })).routeId).toBe(f.route.id);
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: stops[1].id })).routeId).toBe(childId);
      expect((await fresh.getRepository(Reroute).findOneByOrFail({ id: requested.id })).status).toBe('applied');
    } finally { await fresh.destroy(); }
    expect(gateway.emitRouteCreated).toHaveBeenCalledTimes(1);
  });

  it('commits an active blocked-constraints event without applying or emitting a route update', async () => {
    const f = await fixture();
    const target = await db.getRepository(Route).save({ organizationId: f.organizationId,
      vehicleId: f.vehicle.id, jobIds: [], jobCount: 0, status: 'completed', routeData: verifiedRouteData });
    const request = await db.getRepository(Reroute).save({ organizationId: f.organizationId,
      routeId: f.route.id, status: 'approved', exceptionCategory: 'traffic_delay',
      action: 'reassign_stop_to_route', reason: 'Synthetic blocked reroute',
      requestPayload: { jobId: f.job.id, targetRouteId: target.id } });
    const before = await freshState(f, request.id);
    const { service, gateway } = newService();
    await expect(service.applyReroute(f.route.id, request.id, {}, f.actor))
      .rejects.toThrow('Reroute apply blocked by constraints');
    const after = await freshState(f, request.id);
    expect(after.route).toEqual(before.route);
    expect(after.job).toEqual(before.job);
    expect(after.request).toEqual(before.request);
    expect(after.versionCount).toBe(before.versionCount);
    expect(after.eventCount).toBe(before.eventCount + 1);
    expect(await db.getRepository(Event).findOneByOrFail({ routeId: f.route.id,
      code: 'REROUTE_APPLY_BLOCKED_CONSTRAINTS' })).toMatchObject({ organizationId: f.organizationId });
    expect(gateway.emitRouteUpdated).not.toHaveBeenCalled();
  });

  it('rolls back a reroute version and request when final route persistence fails', async () => {
    const f = await fixture();
    const { service, gateway } = newService();
    const requested = await service.requestReroute(f.route.id, { action: 'hold_stop',
      exceptionCategory: 'traffic_delay', reason: 'Synthetic reroute',
      requestPayload: { jobId: f.job.id } }, f.actor);
    await service.approveReroute(f.route.id, requested.id, {}, f.actor);
    const before = await freshState(f, requested.id);
    await db.query(`CREATE FUNCTION "${schema}".reject_synthetic_reroute_apply() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = '${f.route.id}'::uuid AND NEW.route_data ->> 'reroute_state' = 'applied' THEN
          RAISE EXCEPTION 'synthetic reroute persistence failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_synthetic_reroute_apply BEFORE UPDATE ON "${schema}".routes
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_synthetic_reroute_apply()`);
    try {
      await expect(service.applyReroute(f.route.id, requested.id, {}, f.actor))
        .rejects.toThrow('synthetic reroute persistence failure');
      expect(await freshState(f, requested.id)).toEqual(before);
      expect(gateway.emitRouteUpdated).toHaveBeenCalledTimes(2);
      expect(gateway.emitRouteCreated).not.toHaveBeenCalled();
    } finally {
      await db.query(`DROP TRIGGER reject_synthetic_reroute_apply ON "${schema}".routes`);
      await db.query(`DROP FUNCTION "${schema}".reject_synthetic_reroute_apply()`);
    }
  });
});
