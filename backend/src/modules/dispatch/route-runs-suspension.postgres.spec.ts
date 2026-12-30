import { randomUUID } from 'node:crypto';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('route-run service-off boundary with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `trovan6_route_off_${randomUUID().replace(/-/g, '')}`;
  let db: DataSource;
  let Organization: any; let Access: any; let Route: any; let Vehicle: any; let Driver: any;
  let Job: any; let Customer: any;
  let RouteAssignment: any; let RouteRunStop: any; let StopEvent: any;
  let DispatchException: any; let ProofArtifact: any; let RouteRunMessage: any;
  let ProofUploadIntent: any; let NotificationDelivery: any;
  let RouteRunsService: any;
  const entities: any[] = [];
  const verifiedRouteData = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    RouteAssignment = compiled('modules/dispatch/entities/route-assignment.entity.js').RouteAssignment;
    RouteRunStop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    StopEvent = compiled('modules/dispatch/entities/stop-event.entity.js').StopEvent;
    DispatchException = compiled('modules/dispatch/entities/dispatch-exception.entity.js').DispatchException;
    ProofArtifact = compiled('modules/dispatch/entities/proof-artifact.entity.js').ProofArtifact;
    ProofUploadIntent = compiled('modules/dispatch/entities/proof-upload-intent.entity.js').ProofUploadIntent;
    RouteRunMessage = compiled('modules/dispatch/entities/route-run-message.entity.js').RouteRunMessage;
    NotificationDelivery = compiled('modules/notifications/entities/notification-delivery.entity.js').NotificationDelivery;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    RouteRunsService = compiled('modules/dispatch/route-runs.service.js').RouteRunsService;
    const Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    entities.push(Organization, Access, Route, Vehicle, Driver, Shift, Job, Customer, RouteAssignment,
      RouteRunStop, StopEvent, DispatchException, ProofArtifact, ProofUploadIntent,
      RouteRunMessage, NotificationDelivery);
    db = await new DataSource({ type: 'postgres', url, schema, entities, applicationName: schema }).initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
  });

  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture() {
    const organization = await db.getRepository(Organization).save({ name: 'Synthetic route-run customer', slug: randomUUID() });
    const vehicle = await db.getRepository(Vehicle).save({ organizationId: organization.id,
      make: 'Synthetic', model: 'Van', year: 2026, licensePlate: randomUUID().slice(0, 18) });
    const driver = await db.getRepository(Driver).save({
      organizationId: organization.id, firstName: 'Synthetic', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550000000',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2028-01-01T00:00:00Z'),
      employmentStatus: 'active', status: 'available',
    });
    const job = await db.getRepository(Job).save({ ...confirmedTestJob(randomUUID(), organization.id),
      customerName: 'Synthetic cargo', pickupAddress: '', deliveryAddress: 'Test dock',
      timeWindowStart: new Date('2030-01-01T10:00Z'), timeWindowEnd: new Date('2030-01-01T11:00Z') });
    const route = await db.getRepository(Route).save({ organizationId: organization.id, vehicleId: vehicle.id, totalDurationMinutes:60,
      driverId: driver.id, jobIds: [job.id], jobCount: 1,
      routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs([job.id], organization.id) } });
    await db.getRepository(Job).update(job.id, { assignedRouteId: route.id, status: 'scheduled' });
    const audit = { record: vi.fn() };
    const service = new RouteRunsService(db.getRepository(Route),
      { find: async () => [{ id: randomUUID(), organizationId: organization.id, routeId: route.id,
        jobId: job.id, jobStopId: randomUUID(), status: 'PENDING', stopSequence: 1 }] },
      {}, {}, { find: async () => [] }, {}, audit);
    Object.assign(service, { routeRunMessages: db.getRepository(RouteRunMessage) });
    return { organization, vehicle, driver, route, service, audit, actor: {
      userId: randomUUID(), organizationId: organization.id, roles: ['DISPATCHER'],
    } };
  }

  async function stopFixture() {
    const f = await fixture();
    const stop = await db.getRepository(RouteRunStop).save({
      organizationId: f.organization.id, routeId: f.route.id,
      jobId: f.route.jobIds[0], jobStopId: randomUUID(), stopSequence: 1,
      status: 'DISPATCHED', proofRequired: false,
    });
    Object.assign(f.service, {
      routeRunStops: db.getRepository(RouteRunStop),
      stopEvents: db.getRepository(StopEvent),
      exceptions: db.getRepository(DispatchException),
      proofs: db.getRepository(ProofArtifact),
    });
    return { ...f, stop };
  }

  async function proofFixture() {
    const f = await stopFixture();
    const proof = await db.getRepository(ProofArtifact).save({
      organizationId: f.organization.id, routeRunStopId: f.stop.id,
      type: 'DOCUMENT', uri: `local-proof://${f.organization.id}/${f.stop.id}/synthetic.pdf`,
      metadata: { originalName: 'synthetic.pdf', mimeType: 'application/pdf' },
    });
    const readProofFile = vi.fn(async () => ({
      body: Buffer.from('synthetic proof'), contentType: 'application/pdf', filename: 'synthetic.pdf', size: 15,
    }));
    Object.assign(f.service, { proofStorage: { readProofFile } });
    return { ...f, proof, readProofFile };
  }

  async function prepareCompletion(
    f: Awaited<ReturnType<typeof stopFixture>>,
    status: 'DISPATCHED' | 'SERVICED' | 'FAILED' | 'RESCHEDULED' | 'SKIPPED',
    options: { proofRequired?: boolean; recordOutcome?: boolean; actualDeparture?: Date | null } = {},
  ) {
    await db.getRepository(Route).update({ id: f.route.id }, {
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    const terminal = status !== 'DISPATCHED';
    await db.getRepository(RouteRunStop).update({ id: f.stop.id }, {
      status,
      proofRequired: options.proofRequired ?? false,
      actualDeparture: options.actualDeparture === undefined
        ? terminal ? new Date() : null
        : options.actualDeparture,
    });
    if (terminal && options.recordOutcome !== false) {
      await db.getRepository(StopEvent).save({
        organizationId: f.organization.id, routeRunStopId: f.stop.id,
        eventType: status, actorUserId: f.actor.userId,
        payload: status === 'SERVICED' ? {} : { reason: 'Synthetic terminal outcome' },
      });
    }
  }

  it('denies dispatch and start after suspension without route, audit, or provider side effects', async () => {
    const f = await fixture();
    await db.getRepository(Access).save({ organizationId: f.organization.id, status: 'suspended', version: 1 });
    const webhook = vi.fn();
    Object.assign(f.service, { platformService: { dispatchWebhookEvent: webhook } });

    await expect(f.service.dispatchRoute(f.route.id, {}, f.actor)).rejects.toThrow('Customer service is unavailable');
    await expect(f.service.startRoute(f.route.id, f.actor)).rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'planned', workflowStatus: 'planned', actualStart: null, dispatchedAt: null });
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(webhook).not.toHaveBeenCalled();
  });

  it('denies proof bytes and driver manifest after suspension, while active reads still work', async () => {
    const f = await proofFixture();
    Object.assign(f.service, {
      drivers: db.getRepository(Driver), vehicles: db.getRepository(Vehicle),
    });
    const proof = await f.service.getProofArtifactDownload(f.proof.id, f.actor);
    expect(proof.body).toEqual(Buffer.from('synthetic proof'));
    expect((await f.service.getDriverManifest(f.actor)).driver.id).toBe(f.driver.id);
    expect(f.readProofFile).toHaveBeenCalledTimes(1);

    await db.getRepository(Access).save({ organizationId: f.organization.id, status: 'suspended', version: 1 });
    await expect(f.service.getProofArtifactDownload(f.proof.id, f.actor))
      .rejects.toThrow('Customer service is unavailable');
    await expect(f.service.getDriverManifest(f.actor))
      .rejects.toThrow('Customer service is unavailable');
    expect(f.readProofFile).toHaveBeenCalledTimes(1);
  });

  it('waits for reassignment before returning former-driver route, stop, message, proof, or manifest data', async () => {
    const f = await proofFixture();
    Object.assign(f.service, { drivers: db.getRepository(Driver), vehicles: db.getRepository(Vehicle) });
    const nextDriver = await db.getRepository(Driver).save({
      organizationId: f.organization.id, firstName: 'Next', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550000001',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2028-01-01T00:00:00Z'),
      employmentStatus: 'active', status: 'available',
    });
    await db.getRepository(RouteRunMessage).save({
      organizationId: f.organization.id, routeId: f.route.id,
      senderRole: 'DISPATCH', body: 'Private dispatch note',
    });
    await db.getRepository(StopEvent).save({
      organizationId: f.organization.id, routeRunStopId: f.stop.id,
      eventType: 'ARRIVED', actorUserId: f.actor.userId, payload: {},
    });
    const driverActor = { ...f.actor, roles: ['DRIVER'], email: f.driver.email };
    expect((await f.service.detail(f.route.id, driverActor)).routeRun.id).toBe(f.route.id);
    expect((await f.service.getDriverManifest(driverActor)).routes).toHaveLength(1);

    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    const reads: Promise<{ status: 'fulfilled' | 'rejected'; value?: any; reason?: unknown }>[] = [];
    try {
      const route = await writer.manager.getRepository(Route).findOne({
        where: { id: f.route.id, organizationId: f.organization.id },
        lock: { mode: 'pessimistic_write' },
      });
      route.driverId = nextDriver.id;
      await writer.manager.getRepository(Route).save(route);

      const operations = [
        f.service.detail(f.route.id, driverActor),
        f.service.listRouteMessages(f.route.id, driverActor),
        f.service.getStopTimeline(f.stop.id, driverActor),
        f.service.getStopProofs(f.stop.id, driverActor),
        f.service.getProofArtifactDownload(f.proof.id, driverActor),
        f.service.getDriverManifest(driverActor),
      ];
      reads.push(...operations.map((operation) => Promise.resolve(operation).then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason }),
      )));
      expect(await Promise.race([
        Promise.all(reads).then(() => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 150)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      const results = await Promise.all(reads);
      for (const result of results.slice(0, 5)) {
        expect(result.status).toBe('rejected');
        expect(String(result.reason)).toContain('not found');
      }
      expect(results[5]).toMatchObject({ status: 'fulfilled', value: { routes: [] } });
      expect(f.readProofFile).not.toHaveBeenCalled();
      const nextActor = { ...driverActor, email: nextDriver.email };
      expect((await f.service.detail(f.route.id, nextActor)).routeRun.driverId).toBe(nextDriver.id);
      expect((await f.service.getDriverManifest(nextActor)).routes).toHaveLength(1);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
      await Promise.allSettled(reads);
    }
  });

  it('holds reassignment behind an admitted driver proof read until bytes are materialized', async () => {
    const f = await proofFixture();
    Object.assign(f.service, { drivers: db.getRepository(Driver) });
    const actor = { ...f.actor, roles: ['DRIVER'], email: f.driver.email };
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.readProofFile.mockImplementation(async () => {
      entered();
      await gate;
      return { body: Buffer.from('synthetic proof'), contentType: 'application/pdf',
        filename: 'synthetic.pdf', size: 15 };
    });
    const download = f.service.getProofArtifactDownload(f.proof.id, actor);
    await reading;
    const reassignment = db.transaction(async (manager) => {
      const route = await manager.getRepository(Route).findOne({
        where: { id: f.route.id, organizationId: f.organization.id },
        lock: { mode: 'pessimistic_write' },
      });
      route.driverId = null;
      await manager.getRepository(Route).save(route);
    });
    try {
      expect(await Promise.race([
        reassignment.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
    } finally {
      release();
    }
    expect((await download).body).toEqual(Buffer.from('synthetic proof'));
    await reassignment;
    await expect(f.service.getProofArtifactDownload(f.proof.id, actor))
      .rejects.toThrow('not found');
  });

  it('makes admitted proof and manifest reads wait for a suspension holding the organization lock', async () => {
    const f = await proofFixture();
    Object.assign(f.service, { drivers: db.getRepository(Driver), vehicles: db.getRepository(Vehicle) });
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      const proofRead = f.service.getProofArtifactDownload(f.proof.id, f.actor);
      const manifestRead = f.service.getDriverManifest(f.actor);
      expect(await Promise.race([
        Promise.allSettled([proofRead, manifestRead]).then(() => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
      await writer.commitTransaction();
      await expect(proofRead).rejects.toThrow('Customer service is unavailable');
      await expect(manifestRead).rejects.toThrow('Customer service is unavailable');
      expect(f.readProofFile).not.toHaveBeenCalled();
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  });

  it('keeps suspension behind an in-flight local proof read until bytes are materialized', async () => {
    const f = await proofFixture();
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.readProofFile.mockImplementation(async () => ({
      body: Readable.from((async function* () {
        entered();
        await gate;
        yield Buffer.from('synthetic proof');
      })()),
      contentType: 'application/pdf', filename: 'synthetic.pdf', size: 15,
    }));
    const download = f.service.getProofArtifactDownload(f.proof.id, f.actor);
    expect(await Promise.race([
      reading.then(() => 'reading'),
      new Promise((resolve) => setTimeout(() => resolve('not-reading'), 150)),
    ])).toBe('reading');
    const suspend = db.transaction(async (manager) => {
      await manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
    });
    try {
      expect(await Promise.race([
        suspend.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
    } finally {
      release();
    }
    expect((await download).body).toEqual(Buffer.from('synthetic proof'));
    await suspend;
  });

  it('completes proof and enriched manifest reads with a one-connection database pool', async () => {
    const f = await proofFixture();
    const notification = await db.getRepository(NotificationDelivery).save({
      organizationId: f.organization.id, routeId: f.route.id, eventType: 'assignment',
      channel: 'EMAIL', recipient: 'synthetic@example.test', message: 'Scheduled', status: 'SENT',
    });
    const connection = await new DataSource({
      type: 'postgres', url, schema, entities,
      extra: { max: 1, connectionTimeoutMillis: 500 },
    }).initialize();
    try {
      const service = new RouteRunsService(
        connection.getRepository(Route), connection.getRepository(RouteRunStop),
        connection.getRepository(RouteAssignment), connection.getRepository(StopEvent),
        connection.getRepository(DispatchException), connection.getRepository(ProofArtifact),
        { record: vi.fn() },
      );
      Object.assign(service, {
        drivers: connection.getRepository(Driver), vehicles: connection.getRepository(Vehicle),
        routeRunMessages: connection.getRepository(RouteRunMessage),
        proofStorage: { readProofFile: f.readProofFile },
        notificationsService: { list: async (organizationId: string, routeId: string, manager: any) => {
          if (!manager) throw new Error('Driver detail must use its route read transaction');
          return manager.getRepository(NotificationDelivery).find({ where: { organizationId, routeId } });
        } },
      });
      expect((await service.getProofArtifactDownload(f.proof.id, f.actor)).body)
        .toEqual(Buffer.from('synthetic proof'));
      const manifest = await service.getDriverManifest(f.actor);
      expect(manifest.driver.id).toBe(f.driver.id);
      expect(manifest.routes).toHaveLength(1);
      expect(manifest.routes[0].stops).toHaveLength(1);
      const actor = { ...f.actor, roles: ['DRIVER'], email: f.driver.email };
      const detail = await service.detail(f.route.id, actor);
      expect(detail.stops).toHaveLength(1);
      expect(detail.notificationDeliveries.map((delivery: any) => delivery.id)).toEqual([notification.id]);
      expect((await service.getStopTimeline(f.stop.id, actor)).stop.id).toBe(f.stop.id);
      expect((await service.getStopProofs(f.stop.id, actor)).proofs.map((proof: any) => proof.id))
        .toEqual([f.proof.id]);
      expect((await service.listRouteMessages(f.route.id, actor)).messages).toEqual([]);
    } finally {
      await connection.destroy();
    }
  });

  it.each(['dispatch','start','reassign'])('rejects an overnight vehicle booking on %s without committing changes',async(action)=>{
    const f=await stopFixture(), repo=db.getRepository(Route);
    await repo.update({id:f.route.id},{plannedStart:new Date('2030-01-01T08:00Z'),totalDurationMinutes:60});
    await repo.save({organizationId:f.organization.id,vehicleId:f.vehicle.id,jobIds:[],status:'assigned',
      plannedStart:new Date('2029-12-31T23:00Z'),totalDurationMinutes:540,routeData:{solvedDurationSeconds:32401}});
    const run=action==='dispatch'?f.service.dispatchRoute(f.route.id,{},f.actor):
      action==='start'?f.service.startRoute(f.route.id,f.actor):f.service.reassign(f.route.id,{vehicleId:f.vehicle.id},f.actor);
    await expect(run).rejects.toMatchObject({response:{code:'RESOURCE_ALREADY_BOOKED'}});
    expect(await repo.findOneByOrFail({id:f.route.id})).toMatchObject({status:f.route.status,actualStart:null,dispatchedAt:null});
    expect(await db.getRepository(RouteAssignment).countBy({routeId:f.route.id})).toBe(0);
  });

  it('does not start a second live run for a driver even after its planned end',async()=>{
    const f=await stopFixture(),repo=db.getRepository(Route);
    await repo.update({id:f.route.id},{plannedStart:new Date('2030-01-01T08:00Z'),totalDurationMinutes:60});
    await repo.save({organizationId:f.organization.id,driverId:f.driver.id,jobIds:[],status:'in_progress',
      plannedStart:new Date('2029-12-31T23:00Z'),totalDurationMinutes:540,routeData:{solvedDurationSeconds:32400}});
    await expect(f.service.dispatchRoute(f.route.id,{},f.actor)).resolves.toMatchObject({ok:true});
    await expect(f.service.startRoute(f.route.id,f.actor)).rejects.toMatchObject({response:{code:'RESOURCE_ALREADY_BOOKED'}});
    expect((await repo.findOneByOrFail({id:f.route.id})).actualStart).toBeNull();
  });

  it('does not start a truck still checked out to another driver after the shift was due to end',async()=>{
    const f=await stopFixture(), repo=db.getRepository(Route);
    await repo.update({id:f.route.id},{plannedStart:new Date('2030-01-01T08:00Z'),totalDurationMinutes:60});
    const driver=await db.getRepository(Driver).save({organizationId:f.organization.id,firstName:'Synthetic',lastName:'Overnight',
      email:randomUUID()+'@example.invalid',phone:'5550100',licenseNumber:randomUUID(),licenseExpiryDate:'2031-01-01'});
    await db.getRepository('Shift').save({driverId:driver.id,vehicleId:f.vehicle.id,shiftDate:'2029-12-31',status:'in_progress',
      scheduledStart:new Date('2029-12-31T23:00Z'),scheduledEnd:new Date('2030-01-01T08:00Z')});
    await expect(f.service.dispatchRoute(f.route.id,{},f.actor)).resolves.toMatchObject({ok:true});
    await expect(f.service.startRoute(f.route.id,f.actor)).rejects.toMatchObject({response:{code:'SHIFT_RESERVATION_CONFLICT'}});
    expect((await repo.findOneByOrFail({id:f.route.id})).actualStart).toBeNull();
  });

  async function runningPair() {
    const f = await stopFixture();
    const pickup = f.stop.jobStopId, delivery = randomUUID(), jobId = f.stop.jobId;
    const policy = { id: randomUUID(), pickup: false, delivery: false };
    await db.getRepository(Job).update(jobId, { pickupAddress: 'Origin', signaturePolicy: policy });
    const drop = await db.getRepository(RouteRunStop).save({ organizationId: f.organization.id,
      routeId: f.route.id, jobId, jobStopId: delivery, stopSequence: 2, status: 'DISPATCHED', proofRequired: false });
    await db.getRepository(Route).update(f.route.id, { status: 'in_progress', workflowStatus: 'in_progress',
      routeData: { ...f.route.routeData, solvedStopIds: [pickup, delivery],
        signatureInputs: { [jobId]: { id: policy.id, pickup, delivery } } } });
    const notice = vi.spyOn(f.service, 'notifyRouteJobs').mockResolvedValue(undefined);
    return { ...f, drop, notice };
  }

  it('issues a delivered notice only for the completed delivery, never for pickup', async () => {
    const f = await runningPair();
    await f.service.markArrived(f.stop.id, f.actor);
    await f.service.markServiced(f.stop.id, f.actor);
    expect(f.notice).not.toHaveBeenCalled();
    await f.service.markArrived(f.drop.id, f.actor);
    await f.service.markServiced(f.drop.id, f.actor);
    expect(f.notice.mock.calls.map(call => call[1])).toEqual(['arriving_soon', 'delivered']);
    expect(f.notice.mock.calls[1][2]).toMatchObject({ routeRunStopId: f.drop.id });
  });

  it('times delivery notices from the dropoff only after its pickup even without global sequencing', async () => {
    const f = await runningPair();
    const now = new Date();
    await db.getRepository(RouteRunStop).update({ routeId: f.route.id }, { plannedArrival: now });
    Object.assign(f.service, { notificationsService: {
      getCustomerNotificationPolicy: async () => ({
        onTheWayEnabled: true, onTheWayMinutesBefore: 30, onTheWayRequirePreviousCompletion: false,
      }),
    } });
    await f.service.processTimedCustomerNotifications(now);
    expect(f.notice.mock.calls.filter(([route]) => route.id === f.route.id)).toHaveLength(0);
    await f.service.markServiced(f.stop.id, f.actor);
    const notices = f.notice.mock.calls.filter(([route]) => route.id === f.route.id);
    expect(notices).toHaveLength(1);
    expect(notices[0][1]).toBe('en_route');
    expect(notices[0][2]).toMatchObject({ routeRunStopId: f.drop.id });
    await f.service.markServiced(f.drop.id, f.actor);
  });

  it.each(['DISPATCHED', 'FAILED', 'RESCHEDULED', 'SKIPPED'])(
    'blocks delivery events until pickup is serviced, including %s pickup', async status => {
      const f = await runningPair();
      await db.getRepository(RouteRunStop).update(f.stop.id, { status });
      const before = await db.getRepository(RouteRunStop).findOneByOrFail({ id: f.drop.id });
      await expect(f.service.markArrived(f.drop.id, f.actor)).rejects.toThrow(/pickup/i);
      await expect(f.service.markServiced(f.drop.id, f.actor)).rejects.toThrow(/pickup/i);
      expect(await db.getRepository(RouteRunStop).findOneByOrFail({ id: f.drop.id })).toEqual(before);
      expect(await db.getRepository(StopEvent).countBy({ routeRunStopId: f.drop.id })).toBe(0);
      expect(f.notice).not.toHaveBeenCalled();
    });

  it.each(['dispatch', 'start'])('requires ordered pickup evidence and both signature flags at %s', async action => {
    const f = await stopFixture();
    const pickup = f.stop.jobStopId;
    const delivery = randomUUID();
    const jobId = f.stop.jobId;
    const policy = { id: randomUUID(), delivery: true, pickup: false };
    await db.getRepository(Job).update(jobId, { pickupAddress: 'Origin', signaturePolicy: policy });
    await db.getRepository(RouteRunStop).save({ organizationId: f.organization.id, routeId: f.route.id,
      jobId, jobStopId: delivery, stopSequence: 2, status: 'DISPATCHED', proofRequired: true });
    const routeData = { ...f.route.routeData, signatureInputs: { [jobId]: { id: policy.id, pickup, delivery } } };
    const routes = db.getRepository(Route);
    const attempt = () => action === 'start' ? f.service.startRoute(f.route.id, f.actor) :
      f.service.dispatchRoute(f.route.id, {}, f.actor);
    for (const solvedStopIds of [null, [delivery], [pickup, pickup], [delivery, pickup]]) {
      await routes.update(f.route.id, { routeData: { ...routeData, solvedStopIds } });
      const before = await routes.findOneByOrFail({ id: f.route.id });
      await expect(attempt()).rejects.toMatchObject({ response: { blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'PICKUP_SOLVE_REQUIRED' }),
      ]) } });
      expect(await routes.findOneByOrFail({ id: f.route.id })).toEqual(before);
    }
    await routes.update(f.route.id, { routeData: { ...routeData, solvedStopIds: [pickup, delivery] } });
    await expect(attempt()).resolves.toMatchObject({ ok: true });
  });

  it.each(['dispatch','start'])('rejects a missing second stop before %s even when both jobs have solved cargo', async action => {
    const f = await stopFixture();
    const job = await db.getRepository(Job).findOneByOrFail({id:f.stop.jobId});
    const extra = await db.getRepository(Job).save({...job, ...confirmedTestJob(randomUUID(), f.organization.id)});
    const jobIds = [job.id, extra.id];
    const repo = db.getRepository(Route);
    await repo.update(f.route.id, {jobIds, jobCount:2, routeData:{...verifiedRouteData, cargoInputs:testCargoInputs(jobIds, f.organization.id)}});
    const before = await repo.findOneByOrFail({id:f.route.id});
    const op = action==='start' ? f.service.startRoute(f.route.id,f.actor) : f.service.dispatchRoute(f.route.id,{},f.actor);
    await expect(op).rejects.toMatchObject({response:{blockers:expect.arrayContaining([
      expect.objectContaining({code:'ROUTE_STOP_JOB_SET_CHANGED',jobId:extra.id}),
    ])}});
    expect(await repo.findOneByOrFail({id:f.route.id})).toEqual(before);
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it.each(['driver', 'truck', 'shift overrun', 'before shift', 'after shift', 'unknown duration', 'exact handoff'] as const)(
    'checks the actual departure against %s under the route lock', async scenario => {
      const f = await stopFixture(), repo = db.getRepository(Route);
      const time = (hhmm:string) => new Date('2030-01-02T'+hhmm+':00Z');
      await repo.update(f.route.id,{plannedStart:time('08:00'),totalDurationMinutes:scenario==='unknown duration' ? null : 60});
      const next = scenario === 'driver' || scenario === 'truck' || scenario === 'exact handoff';
      if (next) {
        await repo.save({organizationId:f.organization.id, jobIds:[], status:'assigned', plannedStart:time('10:00'),
          totalDurationMinutes:60, driverId:scenario==='truck'?null:f.driver.id,vehicleId:scenario==='driver'?null:f.vehicle.id});
      } else if (scenario !== 'unknown duration') {
        await db.getRepository('Shift').save({driverId:f.driver.id,vehicleId:f.vehicle.id,shiftDate:'2030-01-02',
          status:'scheduled',scheduledStart:time('08:00'),scheduledEnd:time('10:00')});
      }
      const now = time(scenario==='before shift'?'06:00':scenario==='after shift'?'11:00':scenario==='exact handoff'?'09:00':'09:45');
      const before = await repo.findOneByOrFail({id:f.route.id});
      vi.useFakeTimers({toFake:['Date'], now});
      try {
        const op = f.service.startRoute(f.route.id,f.actor);
        if (scenario==='exact handoff') {
          await expect(op).resolves.toMatchObject({routeRun:{status:'in_progress',actualStart:now,plannedStart:time('08:00')}});
          expect((await repo.findOneByOrFail({id:f.route.id})).actualStart).toEqual(now);
        } else {
          const code = next ? 'RESOURCE_ALREADY_BOOKED' : scenario==='unknown duration' ? 'ROUTE_DURATION_REQUIRED' : 'SHIFT_RESERVATION_CONFLICT';
          await expect(op).rejects.toMatchObject({response:{code}});
          expect(await repo.findOneByOrFail({id:f.route.id})).toEqual(before);
          expect(f.audit.record).not.toHaveBeenCalled();
        }
      } finally { vi.useRealTimers(); }
    });

  describe('live route-to-shift handoff', () => {
    const begin = '2030-01-01T23:00:00Z', handoff = '2030-01-02T07:00:00Z', end = '2030-01-02T15:00:00Z';
    // Pin only Date, not the lock/retry timers, to the planned departure.
    beforeEach(() => { vi.useFakeTimers({toFake:['Date'], now:new Date(begin)}); });
    afterEach(() => { vi.useRealTimers(); });
    async function handoffFixture(shared: 'driver' | 'truck' | 'crew', endedRoster = false) {
      const f = await stopFixture();
      const Shifts = compiled('modules/shifts/shifts.service.js').ShiftsService;
      const shifts = new Shifts(db.getRepository('Shift'));
      const driverId = shared !== 'truck' ? f.driver.id : (await db.getRepository(Driver).save({
        ...f.driver, id: randomUUID(), email: randomUUID()+'@example.test', licenseNumber: randomUUID(),
      })).id;
      const vehicleId = shared !== 'driver' ? f.vehicle.id : (await db.getRepository(Vehicle).save({
        ...f.vehicle, id: randomUUID(), licensePlate: randomUUID().slice(0,18),
      })).id;
      await db.getRepository(Route).update(f.route.id, {plannedStart: new Date(begin), totalDurationMinutes: 480});
      if (endedRoster) {
        const prior = await shifts.create({driverId: f.driver.id, vehicleId: f.vehicle.id,
          shiftDate: begin.slice(0,10), scheduledStart: begin, scheduledEnd: handoff}, f.actor);
        await shifts.startShift(prior.id, f.actor);
        await shifts.endShift(prior.id, f.actor);
      }
      await f.service.dispatchRoute(f.route.id, {}, f.actor);
      const book = (start = handoff) => shifts.create({driverId, vehicleId,
        shiftDate: start.slice(0,10), scheduledStart: start, scheduledEnd: end}, f.actor);
      return {...f, shifts, book};
    }

    it.each(['driver','truck','crew'] as const)('keeps a back-to-back %s shift scheduled until route completion', async shared => {
      const f = await handoffFixture(shared, shared === 'truck');
      await f.service.startRoute(f.route.id, f.actor);
      const shift = await f.book(); // May schedule at the planned endpoint even while the route is live.
      const roster = db.getRepository('Shift');
      const before = await roster.findOneByOrFail({id: shift.id});
      await expect(f.shifts.startShift(shift.id, f.actor)).rejects.toMatchObject({status: 409});
      expect(before).toMatchObject({status: 'scheduled', actualStart: null});
      expect(await roster.findOneByOrFail({id: shift.id})).toEqual(before);
      expect(await db.getRepository(Route).findOneByOrFail({id: f.route.id})).toMatchObject({status: 'in_progress', completedAt: null});
      await prepareCompletion(f, 'SERVICED');
      await f.service.completeRoute(f.route.id, f.actor);
      expect(await db.getRepository(Route).findOneByOrFail({id: f.route.id})).toMatchObject({status: 'completed', completedAt: expect.any(Date)});
      await f.shifts.startShift(shift.id, f.actor);
      expect(await f.shifts.findOne(shift.id, f.actor)).toMatchObject({status: 'in_progress', actualStart: expect.any(Date)});
    });

    it('can start the covering shift for its own running crew', async () => {
      const f = await handoffFixture('crew');
      await f.service.startRoute(f.route.id, f.actor);
      const shift = await f.book(begin);
      await expect(f.shifts.startShift(shift.id, f.actor)).resolves.toMatchObject({status:'in_progress'});
    });

    it.each([
      ['driver','route'], ['driver','shift'], ['truck','route'], ['truck','shift'],
    ] as const)('serializes starts sharing a %s with the %s queued first', async (shared, first) => {
      const f = await handoffFixture(shared);
      const shift = await f.book(), gate = db.createQueryRunner();
      const start = {
        route: () => f.service.startRoute(f.route.id, f.actor),
        shift: () => f.shifts.startShift(shift.id, f.actor),
      };
      const waitForWaiters = async (count: number) => {
        const until = performance.now() + 4000;
        do {
          const [row] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND wait_event_type='Lock'", [schema]);
          if (row.n >= count) return;
          await new Promise(resolve => setTimeout(resolve, 15));
        } while (performance.now() < until);
        throw new Error('Did not observe '+count+' competing starts at the database lock');
      };
      const attempts: Promise<PromiseSettledResult<any>[]>[] = [];
      await gate.connect();
      await gate.startTransaction();
      try {
        await gate.manager.getRepository(Organization).findOneOrFail({where:{id:f.organization.id},lock:{mode:'pessimistic_write'}});
        attempts.push(Promise.allSettled([start[first]()]));
        await waitForWaiters(1);
        attempts.push(Promise.allSettled([start[first === 'shift' ? 'route' : 'shift']()]));
        await waitForWaiters(2);
      } finally {
        await gate.rollbackTransaction();
        await gate.release();
        await Promise.all(attempts);
      }
      const [[winner], [loser]] = await Promise.all(attempts);
      expect(winner.status).toBe('fulfilled');
      expect(loser).toMatchObject({status:'rejected', reason:{status:409}});
      expect(await f.shifts.findOne(shift.id, f.actor)).toMatchObject(first === 'shift'
        ? {status:'in_progress',actualStart:expect.any(Date)} : {status:'scheduled',actualStart:null});
      expect(await db.getRepository(Route).findOneByOrFail({id:f.route.id})).toMatchObject(first === 'route'
        ? {status:'in_progress',actualStart:expect.any(Date)} : {status:'assigned',actualStart:null});
    }, 12000);
  });

  it('allows a verified active route to dispatch and start', async () => {
    const f = await stopFixture();
    await expect(f.service.dispatchRoute(f.route.id, {}, f.actor)).resolves.toMatchObject({
      routeRun: { status: 'assigned', workflowStatus: 'ready_for_dispatch' },
    });
    await expect(f.service.startRoute(f.route.id, f.actor)).resolves.toMatchObject({
      routeRun: { status: 'in_progress', workflowStatus: 'in_progress' },
    });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'in_progress', workflowStatus: 'in_progress',
          actualStart: expect.any(Date), dispatchedAt: expect.any(Date) });
    } finally { await fresh.destroy(); }
  });

  it('dispatches and starts through one PostgreSQL connection without a nested pool checkout', async () => {
    const f = await stopFixture();
    const oneConnection = await new DataSource({ type: 'postgres', url, schema, entities,
      extra: { max: 1, connectionTimeoutMillis: 500 } }).initialize();
    try {
      const service = new RouteRunsService(
        oneConnection.getRepository(Route), oneConnection.getRepository(RouteRunStop),
        oneConnection.getRepository(RouteAssignment), oneConnection.getRepository(StopEvent),
        oneConnection.getRepository(DispatchException), oneConnection.getRepository(ProofArtifact),
        { record: vi.fn() },
      );
      await expect(service.dispatchRoute(f.route.id, {}, f.actor)).resolves.toMatchObject({
        routeRun: { status: 'assigned' },
      });
      await expect(service.startRoute(f.route.id, f.actor)).resolves.toMatchObject({
        routeRun: { status: 'in_progress' },
      });
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toMatchObject({
          status: 'in_progress', dispatchedAt: expect.any(Date), actualStart: expect.any(Date),
        });
      } finally { await fresh.destroy(); }
    } finally { await oneConnection.destroy(); }
  });

  it.each(['missing driver', 'inactive driver', 'foreign vehicle', 'open exception'] as const)(
    'does not start a route run with %s and preserves fresh-session state', async (caseName) => {
      const f = await stopFixture();
      if (caseName === 'missing driver') {
        await db.getRepository(Route).update(f.route.id, { driverId: null });
      } else if (caseName === 'inactive driver') {
        await db.getRepository(Driver).update(f.driver.id, { employmentStatus: 'inactive' });
      } else if (caseName === 'foreign vehicle') {
        const foreignOrganization = await db.getRepository(Organization).save({
          name: 'Synthetic foreign', slug: randomUUID(),
        });
        const foreignVehicle = await db.getRepository(Vehicle).save({ organizationId: foreignOrganization.id,
          make: 'Synthetic', model: 'Foreign', year: 2026, licensePlate: randomUUID().slice(0, 18) });
        await db.getRepository(Route).update(f.route.id, { vehicleId: foreignVehicle.id });
      } else {
        await db.getRepository(DispatchException).save({ organizationId: f.organization.id,
          routeId: f.route.id, code: 'ACCESS_ISSUE', message: 'Dock blocked', status: 'OPEN' });
      }
      const beforeRoute = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const webhook = vi.fn();
      Object.assign(f.service, { platformService: { dispatchWebhookEvent: webhook } });

      await expect(f.service.startRoute(f.route.id, f.actor)).rejects.toMatchObject({
        response: { blockers: expect.arrayContaining([expect.objectContaining({
          code: caseName === 'missing driver' ? 'MISSING_DRIVER'
            : caseName === 'inactive driver' ? 'DRIVER_UNAVAILABLE'
              : caseName === 'foreign vehicle' ? 'VEHICLE_UNAVAILABLE' : 'OPEN_EXCEPTION',
        })]) },
      });
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(beforeRoute);
      } finally { await fresh.destroy(); }
      expect(f.audit.record).not.toHaveBeenCalled();
      expect(webhook).not.toHaveBeenCalled();
    },
  );

  it.each(['completed', 'cancelled'] as const)(
    'preserves a %s route and its assignment history when start and reassign are attempted',
    async (status) => {
      const f = await fixture();
      const actualStart = new Date('2026-09-01T09:00:00.000Z');
      await db.getRepository(Route).update({ id: f.route.id }, {
        status, workflowStatus: status, actualStart,
        ...(status === 'completed' ? { completedAt: new Date('2026-09-01T12:00:00.000Z') } : {}),
      });
      Object.assign(f.service, {
        vehicles: db.getRepository(Vehicle), routeAssignments: db.getRepository(RouteAssignment),
      });
      const webhook = vi.fn();
      Object.assign(f.service, { platformService: { dispatchWebhookEvent: webhook } });

      await expect(f.service.startRoute(f.route.id, f.actor)).rejects.toThrow('Route is no longer active');
      await expect(f.service.reassign(f.route.id, {
        driverId: '', vehicleId: f.vehicle.id,
      }, f.actor)).rejects.toThrow('Route is no longer active');

      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
          .toMatchObject({ status, workflowStatus: status, actualStart,
            driverId: f.route.driverId, vehicleId: f.vehicle.id });
        expect(await fresh.getRepository(RouteAssignment).countBy({ routeId: f.route.id })).toBe(0);
      } finally { await fresh.destroy(); }
      expect(f.audit.record).not.toHaveBeenCalled();
      expect(webhook).not.toHaveBeenCalled();
    },
  );

  it('makes a route-run wait for a suspension already holding the organization lock', async () => {
    const f = await fixture();
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      const dispatch = f.service.dispatchRoute(f.route.id, {}, f.actor);
      expect(await Promise.race([
        dispatch.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
      await writer.commitTransaction();
      await expect(dispatch).rejects.toThrow('Customer service is unavailable');
      expect((await db.getRepository(Route).findOneByOrFail({ id: f.route.id })).status).toBe('planned');
      expect(f.audit.record).not.toHaveBeenCalled();
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  });

  it('makes suspension wait for an in-flight route-run, then leaves the completed transition visible', async () => {
    const f = await stopFixture();
    let releaseReadiness!: () => void;
    let enteredReadiness!: () => void;
    const gate = new Promise<void>((resolve) => { releaseReadiness = resolve; });
    const entered = new Promise<void>((resolve) => { enteredReadiness = resolve; });
    const readiness = f.service.getDispatchReadiness.bind(f.service);
    f.service.getDispatchReadiness = async (...args: any[]) => {
      enteredReadiness();
      await gate;
      return readiness(...args);
    };
    const dispatch = f.service.dispatchRoute(f.route.id, {}, f.actor);
    await entered;
    const suspend = db.transaction(async (manager) => {
      await manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
    });
    try {
      expect(await Promise.race([
        suspend.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
    } finally {
      releaseReadiness();
    }
    await expect(dispatch).resolves.toMatchObject({ routeRun: { status: 'assigned' } });
    await suspend;
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).status).toBe('assigned');
      expect((await fresh.getRepository(Access).findOneByOrFail({ organizationId: f.organization.id })).status)
        .toBe('suspended');
    } finally { await fresh.destroy(); }
  });

  it('does not complete an in-flight route after suspension wins the organization lock', async () => {
    const f = await fixture();
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const reachedPrecheck = new Promise<void>((resolve) => { entered = resolve; });
    const original = f.service.getAccessibleRoute.bind(f.service);
    f.service.getAccessibleRoute = async (...args: any[]) => {
      const route = await original(...args);
      entered();
      await gate;
      return route;
    };
    const webhook = vi.fn();
    Object.assign(f.service, { platformService: { dispatchWebhookEvent: webhook } });
    const completion = f.service.completeRoute(f.route.id, f.actor);
    await reachedPrecheck;
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await writer.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
      resume();
      expect(await Promise.race([
        completion.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      await expect(completion).rejects.toThrow('Customer service is unavailable');
    } finally {
      resume();
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'planned', workflowStatus: 'planned', completedAt: null });
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(webhook).not.toHaveBeenCalled();
  });

  it('denies suspended reassignment without a route change or assignment history', async () => {
    const f = await fixture();
    Object.assign(f.service, {
      vehicles: db.getRepository(Vehicle), routeAssignments: db.getRepository(RouteAssignment),
    });
    await db.getRepository(Access).save({ organizationId: f.organization.id, status: 'suspended', version: 1 });
    await expect(f.service.reassign(f.route.id, {
      driverId: '', vehicleId: f.vehicle.id,
    }, f.actor)).rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).driverId)
        .toBe(f.route.driverId);
      expect(await fresh.getRepository(RouteAssignment).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it.each(['explicit', 'driver default', 'in progress'])(
    'preserves the original truck and solve after a rejected %s substitution', async (mode) => {
      const f = await stopFixture();
      const vehicles = db.getRepository(Vehicle);
      // The confirmed fixture has one 420 lb pallet, too heavy for this 100 kg truck.
      await vehicles.update(f.vehicle.id, { capacityWeightKg: 500 });
      const other = await vehicles.save({ organizationId: f.organization.id, make: 'Synthetic',
        model: 'Small van', year: 2026, licensePlate: randomUUID().slice(0, 18), capacityWeightKg: 100 });
      if (mode === 'driver default') {
        await db.getRepository(Driver).update(f.driver.id, { currentVehicleId: other.id });
      }
      if (mode === 'in progress') {
        await db.getRepository(Route).update(f.route.id, { status: 'in_progress', actualStart: new Date() });
      }
      Object.assign(f.service, { routeAssignments: db.getRepository(RouteAssignment) });
      const before = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
      const change = mode === 'driver default' ? { driverId: f.driver.id } : { vehicleId: other.id };

      await expect(f.service.reassign(f.route.id, change, f.actor))
        .rejects.toMatchObject({ response: { code: 'ROUTE_VEHICLE_REQUIRES_REOPTIMIZATION' } });
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id })).toEqual(before);
        expect(await fresh.getRepository(RouteAssignment).countBy({ routeId: f.route.id })).toBe(0);
        expect(f.audit.record).not.toHaveBeenCalled();
      } finally { await fresh.destroy(); }
    },
  );

  it('persists active completion and reassignment with a matching assignment record', async () => {
    const completion = await stopFixture();
    await prepareCompletion(completion, 'SERVICED');
    await expect(completion.service.completeRoute(completion.route.id, completion.actor))
      .resolves.toMatchObject({ routeRun: { status: 'completed', workflowStatus: 'completed' } });

    const reassignment = await fixture();
    Object.assign(reassignment.service, {
      vehicles: db.getRepository(Vehicle), routeAssignments: db.getRepository(RouteAssignment),
    });
    await expect(reassignment.service.reassign(reassignment.route.id, {
      driverId: '', vehicleId: reassignment.vehicle.id,
    }, reassignment.actor)).resolves.toMatchObject({ routeRun: {
      driverId: null, vehicleId: reassignment.vehicle.id,
    } });

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: completion.route.id }))
        .toMatchObject({ status: 'completed', workflowStatus: 'completed', completedAt: expect.any(Date) });
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: reassignment.route.id })).driverId)
        .toBeNull();
      expect(await fresh.getRepository(RouteAssignment).find({ where: { routeId: reassignment.route.id } }))
        .toMatchObject([{ driverId: null, vehicleId: reassignment.vehicle.id }]);
    } finally { await fresh.destroy(); }
  });

  it('keeps terminal stop evidence unchanged after route completion in a fresh session', async () => {
    const f = await stopFixture();
    await prepareCompletion(f, 'SERVICED');
    await f.service.completeRoute(f.route.id, f.actor);
    const beforeEvents = await db.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id });
    f.audit.record.mockClear();

    await expect(f.service.markArrived(f.stop.id, f.actor))
      .rejects.toThrow('Route is no longer active');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id }))
        .toMatchObject({ status: 'SERVICED', actualDeparture: expect.any(Date) });
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id }))
        .toBe(beforeEvents);
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'completed', completedAt: expect.any(Date) });
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('does not persist outcomes before route start or replace a terminal stop outcome', async () => {
    const f = await stopFixture();
    await expect(f.service.markArrived(f.stop.id, f.actor)).rejects.toThrow('Route has not started');
    await expect(f.service.failStop(f.stop.id, 'Synthetic failure', f.actor))
      .rejects.toThrow('Route has not started');
    await db.getRepository(Route).update({ id: f.route.id }, {
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    await f.service.markArrived(f.stop.id, f.actor);
    await f.service.failStop(f.stop.id, 'Synthetic failure', f.actor);
    const eventsBefore = await db.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id });
    const exceptionsBefore = await db.getRepository(DispatchException).countBy({ routeRunStopId: f.stop.id });
    f.audit.record.mockClear();
    await expect(f.service.markArrived(f.stop.id, f.actor)).rejects.toThrow('terminal outcome');
    await expect(f.service.rescheduleStop(f.stop.id, 'Synthetic later request', f.actor))
      .rejects.toThrow('terminal outcome');

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id }))
        .toMatchObject({ status: 'FAILED', actualArrival: expect.any(Date), actualDeparture: expect.any(Date) });
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id }))
        .toBe(eventsBefore);
      expect(await fresh.getRepository(DispatchException).countBy({ routeRunStopId: f.stop.id }))
        .toBe(exceptionsBefore);
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('does not persist proof, upload intent, or note after final route completion', async () => {
    const f = await stopFixture();
    await prepareCompletion(f, 'SERVICED');
    await f.service.completeRoute(f.route.id, f.actor);
    const proofStorage = {
      planProofFile: vi.fn(() => ({ uri: 'r2://synthetic/proof', metadata: {
        storageKey: 'proof', storageProvider: 'r2', storageBucket: 'synthetic',
      } })),
      saveProofFile: vi.fn(),
    };
    Object.assign(f.service, { proofStorage });
    const proofBefore = await db.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id });
    const intentBefore = await db.getRepository(ProofUploadIntent).countBy({ routeRunStopId: f.stop.id });
    const eventBefore = await db.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id });
    f.audit.record.mockClear();
    await expect(f.service.addProof(f.stop.id, { type: 'SIGNATURE', uri: 'inline-signature',
      metadata: { signerName: 'Synthetic signer', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]] },
    }, f.actor)).rejects.toThrow('Route is no longer active');
    await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'), originalname: 'proof.pdf', mimetype: 'application/pdf',
    }, f.actor)).rejects.toThrow('Route is no longer active');
    await expect(f.service.recordProofDecision(f.stop.id, { type: 'BOL', required: false }, f.actor))
      .rejects.toThrow('Route is no longer active');
    await expect(f.service.addNote(f.stop.id, 'Late edit', f.actor))
      .rejects.toThrow('Route is no longer active');

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'completed' });
      expect(await fresh.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id }))
        .toBe(proofBefore);
      expect(await fresh.getRepository(ProofUploadIntent).countBy({ routeRunStopId: f.stop.id }))
        .toBe(intentBefore);
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id }))
        .toBe(eventBefore);
      expect((await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id })).notes)
        .toBeNull();
    } finally { await fresh.destroy(); }
    expect(proofStorage.saveProofFile).not.toHaveBeenCalled();
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('does not issue timed links for a pre-suspension route after reactivation', async () => {
    const f = await stopFixture();
    const now = new Date();
    await db.getRepository(Route).update({ id: f.route.id }, {
      status: 'in_progress', workflowStatus: 'in_progress', jobIds: [f.stop.jobId],
      createdAt: new Date(now.getTime() - 86_400_000),
    });
    await db.getRepository(RouteRunStop).update({ id: f.stop.id }, { plannedArrival: now });
    const notifyCustomer = vi.fn(async () => []);
    const issue = vi.fn(async (routeId: string) => ({
      link: { id: randomUUID() }, recipientJobIds: routeId === f.route.id
        ? [f.stop.jobId] : [],
    }));
    Object.assign(f.service, {
      notificationsService: {
        getCustomerNotificationPolicy: vi.fn(async () => ({
          onTheWayEnabled: true, onTheWayMinutesBefore: 30,
          onTheWayRequirePreviousCompletion: true,
        })), notifyCustomer,
      },
      publicTrackingLifetime: { issue },
      jwtService: { signAsync: vi.fn(async () => 'synthetic-tracking-token') },
    });
    await db.getRepository(Access).save({ organizationId: f.organization.id,
      status: 'suspended', version: 1, changedAt: new Date(now.getTime() - 2_000) });
    expect(await f.service.processTimedCustomerNotifications(now))
      .toMatchObject({ eligibleStops: 0 });
    await db.getRepository(Access).save({ organizationId: f.organization.id,
      status: 'active', version: 2, changedAt: new Date(now.getTime() - 1_000) });
    expect(await f.service.processTimedCustomerNotifications(now))
      .toMatchObject({ eligibleStops: 0 });
    expect(issue).not.toHaveBeenCalled();
    expect(notifyCustomer).not.toHaveBeenCalled();

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Access).findOneByOrFail({ organizationId: f.organization.id }))
        .toMatchObject({ status: 'active', version: 2 });
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'in_progress' });
      expect(await fresh.getRepository(NotificationDelivery).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('rejects completion of an unresolved stop without route, audit, or webhook side effects', async () => {
    const f = await stopFixture();
    await prepareCompletion(f, 'DISPATCHED');
    const webhook = vi.fn();
    Object.assign(f.service, { platformService: { dispatchWebhookEvent: webhook } });

    await expect(f.service.completeRoute(f.route.id, f.actor)).rejects.toMatchObject({
      response: { blockers: [expect.objectContaining({ code: 'STOP_NOT_TERMINAL', stopId: f.stop.id })] },
    });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'in_progress', workflowStatus: 'in_progress', completedAt: null });
      expect((await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id })).status).toBe('DISPATCHED');
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(webhook).not.toHaveBeenCalled();
  });

  it('does not vacuously complete a route with no persisted stops', async () => {
    const f = await fixture();
    await db.getRepository(Route).update({ id: f.route.id }, {
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    await expect(f.service.completeRoute(f.route.id, f.actor)).rejects.toMatchObject({
      response: { blockers: [{ code: 'NO_STOPS' }] },
    });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'in_progress', completedAt: null });
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('requires a recorded terminal outcome and real drawn signature before completion', async () => {
    const f = await stopFixture();
    await prepareCompletion(f, 'SERVICED', { proofRequired: true, recordOutcome: false });
    await expect(f.service.completeRoute(f.route.id, f.actor)).rejects.toMatchObject({
      response: { blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'OUTCOME_NOT_RECORDED', stopId: f.stop.id }),
        expect.objectContaining({ code: 'REQUIRED_PROOF_MISSING', stopId: f.stop.id }),
      ]) },
    });
    await db.getRepository(StopEvent).save({ organizationId: f.organization.id,
      routeRunStopId: f.stop.id, eventType: 'SERVICED', actorUserId: f.actor.userId, payload: {} });
    await db.getRepository(ProofArtifact).save({ organizationId: f.organization.id,
      routeRunStopId: f.stop.id, type: 'SIGNATURE', uri: 'inline-signature',
      metadata: { signerName: 'Name only, no trace' } });
    await expect(f.service.completeRoute(f.route.id, f.actor)).rejects.toMatchObject({
      response: { blockers: [expect.objectContaining({ code: 'REQUIRED_PROOF_MISSING', stopId: f.stop.id })] },
    });
    const freshBeforeProof = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await freshBeforeProof.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'in_progress', completedAt: null });
    } finally { await freshBeforeProof.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();

    await db.getRepository(ProofArtifact).save({ organizationId: f.organization.id,
      routeRunStopId: f.stop.id, type: 'SIGNATURE', uri: 'inline-signature',
      metadata: { signerName: 'Synthetic recipient', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.8 }]] } });
    await expect(f.service.completeRoute(f.route.id, f.actor)).resolves.toMatchObject({
      routeRun: { status: 'completed' },
    });
    const freshAfterProof = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await freshAfterProof.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ status: 'completed', completedAt: expect.any(Date) });
    } finally { await freshAfterProof.destroy(); }
  });

  it.each(['FAILED', 'RESCHEDULED', 'SKIPPED'] as const)(
    'accepts a recorded %s outcome without falsely requiring delivered proof', async (status) => {
      const f = await stopFixture();
      await prepareCompletion(f, status, { proofRequired: true });
      await expect(f.service.completeRoute(f.route.id, f.actor)).resolves.toMatchObject({
        routeRun: { status: 'completed' },
      });
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Route).findOneByOrFail({ id: f.route.id }))
          .toMatchObject({ status: 'completed', completedAt: expect.any(Date) });
        expect((await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id })).status).toBe(status);
      } finally { await fresh.destroy(); }
    },
  );

  it('reconciles serviced and follow-up jobs with the completed route in a fresh session', async () => {
    const f = await stopFixture();
    const windowStart = new Date('2026-11-13T09:00:00Z');
    const windowEnd = new Date('2026-11-13T12:00:00Z');
    const makeJob = (customerName: string) => db.getRepository(Job).save({
      organizationId: f.organization.id, customerName,
      pickupAddress: 'Depot', deliveryAddress: 'Customer',
      timeWindowStart: windowStart, timeWindowEnd: windowEnd,
      status: 'assigned', assignedRouteId: f.route.id,
    });
    const servicedJob = await makeJob('Synthetic serviced customer');
    const followUpJob = await makeJob('Synthetic follow-up customer');
    await db.getRepository(Route).update({ id: f.route.id }, {
      jobIds: [servicedJob.id, followUpJob.id], jobCount: 2,
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    await db.getRepository(RouteRunStop).update({ id: f.stop.id }, {
      jobId: servicedJob.id, status: 'SERVICED', actualDeparture: new Date(),
    });
    await db.getRepository(StopEvent).save({
      organizationId: f.organization.id, routeRunStopId: f.stop.id,
      eventType: 'SERVICED', actorUserId: f.actor.userId, payload: {},
    });
    const followUpStop = await db.getRepository(RouteRunStop).save({
      organizationId: f.organization.id, routeId: f.route.id,
      jobId: followUpJob.id, jobStopId: randomUUID(), stopSequence: 2,
      status: 'FAILED', actualDeparture: new Date(), proofRequired: false,
    });
    await db.getRepository(StopEvent).save({
      organizationId: f.organization.id, routeRunStopId: followUpStop.id,
      eventType: 'FAILED', actorUserId: f.actor.userId, payload: { reason: 'Synthetic failure' },
    });

    await expect(f.service.completeRoute(f.route.id, f.actor)).resolves.toMatchObject({
      routeRun: { status: 'completed', jobIds: [servicedJob.id], jobCount: 1 },
    });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: servicedJob.id })).toMatchObject({
        status: 'completed', assignedRouteId: f.route.id, completedAt: expect.any(Date),
      });
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: followUpJob.id })).toMatchObject({
        status: 'pending', assignedRouteId: null, completedAt: null,
      });
      expect(await fresh.getRepository(Vehicle).findOneByOrFail({ id: f.vehicle.id })).toMatchObject({
        status: 'available',
      });
    } finally { await fresh.destroy(); }
  });

  it('does not record an in-flight arrival after suspension wins the organization lock', async () => {
    const f = await stopFixture();
    await db.getRepository(Route).update({ id: f.route.id }, {
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const reachedPrecheck = new Promise<void>((resolve) => { entered = resolve; });
    const original = f.service.getStop.bind(f.service);
    f.service.getStop = async (...args: any[]) => {
      const stop = await original(...args);
      entered();
      await gate;
      return stop;
    };
    const arrival = f.service.markArrived(f.stop.id, f.actor);
    await reachedPrecheck;
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await writer.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
      resume();
      expect(await Promise.race([
        arrival.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      await expect(arrival).rejects.toThrow('Customer service is unavailable');
    } finally {
      resume();
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id })).status)
        .toBe('DISPATCHED');
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('denies suspended note changes without a stop or event write', async () => {
    const f = await stopFixture();
    await db.getRepository(Access).save({ organizationId: f.organization.id, status: 'suspended', version: 1 });
    await expect(f.service.addNote(f.stop.id, 'Synthetic note', f.actor))
      .rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id })).notes)
        .toBeNull();
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('rolls back stop and event when the related exception cannot be saved', async () => {
    const f = await stopFixture();
    await db.getRepository(Route).update({ id: f.route.id }, {
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    const exceptions = db.getRepository(DispatchException);
    Object.assign(f.service, { exceptions: {
      create: (value: Record<string, unknown>) => exceptions.create({
        ...value, code: 'X'.repeat(60),
      }),
      save: exceptions.save.bind(exceptions),
    } });
    await expect(f.service.failStop(f.stop.id, 'Synthetic failure', f.actor)).rejects.toThrow();
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id })).status)
        .toBe('DISPATCHED');
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await fresh.getRepository(DispatchException).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('persists active arrival, note, failure, event history, and matching exception', async () => {
    const f = await stopFixture();
    await db.getRepository(Route).update({ id: f.route.id }, {
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    await expect(f.service.markArrived(f.stop.id, f.actor)).resolves.toMatchObject({
      stop: { status: 'ARRIVED' },
    });
    await expect(f.service.addNote(f.stop.id, 'Synthetic gate instruction', f.actor))
      .resolves.toMatchObject({ stop: { notes: 'Synthetic gate instruction' } });
    await expect(f.service.failStop(f.stop.id, 'Synthetic customer unavailable', f.actor))
      .resolves.toMatchObject({ stop: { status: 'FAILED' }, exception: { code: 'STOP_FAILED' } });

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: f.stop.id }))
        .toMatchObject({ status: 'FAILED', notes: 'Synthetic gate instruction',
          actualArrival: expect.any(Date), actualDeparture: expect.any(Date) });
      const eventTypes = (await fresh.getRepository(StopEvent).find({ where: {
        routeRunStopId: f.stop.id,
      } })).map((event: any) => event.eventType);
      expect(eventTypes).toHaveLength(3);
      expect(eventTypes).toEqual(expect.arrayContaining(['ARRIVED', 'NOTE_ADDED', 'FAILED']));
      expect(await fresh.getRepository(DispatchException).find({ where: { routeRunStopId: f.stop.id } }))
        .toMatchObject([{ code: 'STOP_FAILED', message: 'Synthetic customer unavailable' }]);
    } finally { await fresh.destroy(); }
  });

  it('does not capture an in-flight signature after suspension wins the organization lock', async () => {
    const f = await stopFixture();
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const reachedPrecheck = new Promise<void>((resolve) => { entered = resolve; });
    const original = f.service.getStop.bind(f.service);
    f.service.getStop = async (...args: any[]) => {
      const stop = await original(...args);
      entered();
      await gate;
      return stop;
    };
    const capture = f.service.addProof(f.stop.id, {
      type: 'SIGNATURE', uri: 'inline-signature', metadata: { signerName: 'Synthetic recipient',
        strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]] },
    }, f.actor);
    await reachedPrecheck;
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await writer.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
      resume();
      expect(await Promise.race([
        capture.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      await expect(capture).rejects.toThrow('Customer service is unavailable');
    } finally {
      resume();
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('denies suspended file proof before storage is called', async () => {
    const f = await stopFixture();
    const saveProofFile = vi.fn(async () => ({
      uri: 'r2://synthetic-bucket/synthetic-key',
      metadata: { storageProvider: 'r2', storageKey: 'synthetic-key',
        originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24 },
    }));
    Object.assign(f.service, { proofStorage: { saveProofFile, planProofFile: vi.fn(() => ({
      uri: 'r2://synthetic-bucket/synthetic-key',
      metadata: { storageProvider: 'r2', storageKey: 'synthetic-key' },
    })) } });
    await db.getRepository(Access).save({
      organizationId: f.organization.id, status: 'suspended', version: 1,
    });
    await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor)).rejects.toThrow('Customer service is unavailable');
    expect(saveProofFile).not.toHaveBeenCalled();
    expect(await db.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    expect(await db.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
  });

  it('does not call proof storage when suspension wins an in-flight upload', async () => {
    const f = await stopFixture();
    const saveProofFile = vi.fn(async () => ({
      uri: 'r2://synthetic-bucket/synthetic-key',
      metadata: { storageProvider: 'r2', storageKey: 'synthetic-key',
        originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24 },
    }));
    Object.assign(f.service, { proofStorage: { saveProofFile, planProofFile: vi.fn(() => ({
      uri: 'r2://synthetic-bucket/synthetic-key',
      metadata: { storageProvider: 'r2', storageKey: 'synthetic-key' },
    })) } });
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const reachedPrecheck = new Promise<void>((resolve) => { entered = resolve; });
    const original = f.service.getStop.bind(f.service);
    f.service.getStop = async (...args: any[]) => {
      const stop = await original(...args);
      entered();
      await gate;
      return stop;
    };
    const upload = f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor);
    await reachedPrecheck;
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await writer.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
      resume();
      expect(await Promise.race([
        upload.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      await expect(upload).rejects.toThrow('Customer service is unavailable');
    } finally {
      resume();
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
    expect(saveProofFile).not.toHaveBeenCalled();
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('rolls back signature proof when its event cannot be saved', async () => {
    const f = await stopFixture();
    const events = db.getRepository(StopEvent);
    Object.assign(f.service, { stopEvents: {
      create: (value: Record<string, unknown>) => events.create({
        ...value, eventType: 'X'.repeat(60),
      }),
      save: events.save.bind(events),
    } });
    await expect(f.service.addProof(f.stop.id, {
      type: 'SIGNATURE', uri: 'inline-signature', metadata: { signerName: 'Synthetic recipient',
        strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]] },
    }, f.actor)).rejects.toThrow();
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('rolls back a proof-decision update when its event cannot be saved', async () => {
    const f = await stopFixture();
    const original = await f.service.recordProofDecision(f.stop.id, {
      type: 'BOL', required: false, reason: 'Original decision',
    }, f.actor);
    const events = db.getRepository(StopEvent);
    Object.assign(f.service, { stopEvents: {
      create: (value: Record<string, unknown>) => events.create({
        ...value, eventType: 'X'.repeat(60),
      }),
      save: events.save.bind(events),
    } });
    await expect(f.service.recordProofDecision(f.stop.id, {
      type: 'BOL', required: false, reason: 'Changed decision',
    }, f.actor)).rejects.toThrow();
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(ProofArtifact).findOneByOrFail({ id: original.proof.id }))
        .toMatchObject({ metadata: { reason: 'Original decision' } });
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(1);
    } finally { await fresh.destroy(); }
  });

  it.each(['SERVICED', 'SKIPPED', 'FAILED', 'RESCHEDULED'])(
    'rejects new proof and decisions on %s stops even without an action ID', async status => {
      const f = await stopFixture();
      await db.getRepository(RouteRunStop).update(f.stop.id, { status });
      const saveProofFile = vi.fn();
      Object.assign(f.service, { proofStorage: { saveProofFile, planProofFile: () => ({ metadata: {} }) } });
      await expect(f.service.addProof(f.stop.id, {
        type: 'SIGNATURE', uri: 'inline-signature', metadata: { signerName: 'Synthetic recipient',
          strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]] },
      }, f.actor)).rejects.toThrow('Stop is no longer active');
      await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
        originalname: 'receipt.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
      }, f.actor)).rejects.toThrow('Stop is no longer active');
      await expect(f.service.recordProofDecision(f.stop.id, {
        type: 'BOL', required: false, reason: 'No longer needed',
      }, f.actor)).rejects.toThrow('Stop is no longer active');
      expect(saveProofFile).not.toHaveBeenCalled();
      expect(await db.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await db.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    },
  );

  it('persists active signature, document, and decision proof with scoped events', async () => {
    const f = await stopFixture();
    const stored = {
      uri: `r2://synthetic-bucket/${f.organization.id}/${f.stop.id}/synthetic-file`,
      metadata: { storageProvider: 'r2', storageKey: `${f.organization.id}/${f.stop.id}/synthetic-file`,
        originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24 },
    };
    const saveProofFile = vi.fn(async () => stored);
    Object.assign(f.service, { proofStorage: { saveProofFile, planProofFile: vi.fn(() => stored) } });
    await f.service.addProof(f.stop.id, {
      type: 'SIGNATURE', uri: 'inline-signature', metadata: { signerName: 'Synthetic recipient',
        strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]] },
    }, f.actor);
    await f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor);
    await f.service.recordProofDecision(f.stop.id, {
      type: 'BOL', required: false, reason: 'Not required for synthetic stop',
    }, f.actor);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const proofs = await fresh.getRepository(ProofArtifact).find({ where: { routeRunStopId: f.stop.id } });
      const events = await fresh.getRepository(StopEvent).find({ where: { routeRunStopId: f.stop.id } });
      expect(proofs.map((proof: any) => proof.type)).toEqual(expect.arrayContaining([
        'SIGNATURE', 'DOCUMENT', 'BOL_DECISION',
      ]));
      expect(proofs).toHaveLength(3);
      expect(events.map((event: any) => event.eventType)).toEqual(expect.arrayContaining([
        'PROOF_CAPTURED', 'PROOF_DECISION',
      ]));
      expect(events).toHaveLength(3);
      expect(proofs.every((proof: any) => proof.organizationId === f.organization.id)).toBe(true);
      expect(events.every((event: any) => event.organizationId === f.organization.id)).toBe(true);
    } finally { await fresh.destroy(); }
    expect(saveProofFile).toHaveBeenCalledTimes(1);
    expect(await db.getRepository(ProofUploadIntent).findOneByOrFail({ storageUri: stored.uri }))
      .toMatchObject({ status: 'completed', organizationId: f.organization.id, routeRunStopId: f.stop.id });
  });

  it('commits an exact upload intent before the provider call and preserves it after an unknown upload result', async () => {
    const f = await stopFixture();
    const storageKey = `${f.organization.id}/${f.stop.id}/123-12345678-1234-1234-1234-123456789abc-receipt.pdf`;
    const planned = { uri: `r2://synthetic-bucket/${storageKey}`, metadata: {
      storageProvider: 'r2', storageBucket: 'synthetic-bucket', storageKey,
      originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24,
      checksumSha256: 'synthetic-checksum',
    } };
    const saveProofFile = vi.fn(async () => {
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(ProofUploadIntent).findOneByOrFail({ storageUri: planned.uri }))
          .toMatchObject({ status: 'pending', organizationId: f.organization.id, routeRunStopId: f.stop.id });
      } finally { await fresh.destroy(); }
      throw new Error('Synthetic provider accepted bytes but response was lost');
    });
    Object.assign(f.service, { proofStorage: { planProofFile: vi.fn(() => planned), saveProofFile } });
    await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor)).rejects.toThrow('response was lost');
    expect(saveProofFile).toHaveBeenCalledTimes(1);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const pending = await fresh.getRepository(ProofUploadIntent).findOneByOrFail({ storageUri: planned.uri });
      expect(pending)
        .toMatchObject({ status: 'pending', proofId: null, settledAt: null });
      expect(await fresh.getRepository(ProofArtifact).countBy({ uri: planned.uri })).toBe(0);
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      const review = compiled('scripts/review-proof-upload-intents.js').reviewPendingProofUploadIntents;
      const report = await review(fresh, { minimumAgeMinutes: 0, limit: 100 });
      expect(pending.createdAt.getTime()).toBeLessThanOrEqual(Date.parse(report.cutoff));
      expect(report.rows).toContainEqual(expect.objectContaining({
        organizationId: f.organization.id,
        routeRunStopId: f.stop.id,
        ownershipValid: true,
        databaseReferenced: false,
        providerObjectPresence: 'not_checked',
      }));
      const checkProofObjectPresence = vi.fn(async () => 'present');
      const checked = await review(fresh, {
        minimumAgeMinutes: 0, limit: 100, checkStorage: true,
        storage: { checkProofObjectPresence },
      });
      expect(checkProofObjectPresence).toHaveBeenCalledWith(expect.objectContaining({ uri: planned.uri }), {
        organizationId: f.organization.id, routeRunStopId: f.stop.id,
      });
      expect(checked.rows).toContainEqual(expect.objectContaining({
        attemptId: pending.id, databaseReferenced: false,
        referenceOwnershipValid: null, providerObjectPresence: 'present',
      }));
      expect(JSON.stringify(report)).not.toContain(planned.uri);
    } finally { await fresh.destroy(); }
  });

  it('cleans only the uploaded proof object after an event failure rolls back the database', async () => {
    const f = await stopFixture();
    const storageKey = `${f.organization.id}/${f.stop.id}/123-12345678-1234-1234-1234-123456789abc-receipt.pdf`;
    const stored = { uri: `r2://synthetic-bucket/${storageKey}`, metadata: {
      storageProvider: 'r2', storageBucket: 'synthetic-bucket', storageKey,
      originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24,
      checksumSha256: 'synthetic-checksum',
    } };
    const saveProofFile = vi.fn(async () => stored);
    const deleteProofFile = vi.fn(async () => {
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try { expect(await fresh.getRepository(ProofArtifact).countBy({ uri: stored.uri })).toBe(0); }
      finally { await fresh.destroy(); }
    });
    const events = db.getRepository(StopEvent);
    Object.assign(f.service, {
      proofStorage: { saveProofFile, deleteProofFile, planProofFile: vi.fn(() => stored) },
      stopEvents: { create: (value: Record<string, unknown>) => events.create({
        ...value, eventType: 'X'.repeat(60),
      }) },
    });
    await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor)).rejects.toThrow();
    expect(saveProofFile).toHaveBeenCalledTimes(1);
    expect(deleteProofFile).toHaveBeenCalledExactlyOnceWith(stored, {
      organizationId: f.organization.id, routeRunStopId: f.stop.id,
    });
    expect(await db.getRepository(ProofUploadIntent).findOneByOrFail({ storageUri: stored.uri }))
      .toMatchObject({ status: 'cleaned', proofId: null, settledAt: expect.any(Date) });
    expect(f.audit.record).not.toHaveBeenCalled();
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(ProofArtifact).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await fresh.getRepository(StopEvent).countBy({ routeRunStopId: f.stop.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });

  it('requires operator review when deletion of an unreferenced upload cannot be confirmed', async () => {
    const f = await stopFixture();
    const storageKey = `${f.organization.id}/${f.stop.id}/123-12345678-1234-1234-1234-123456789abc-receipt.pdf`;
    const stored = { uri: `r2://synthetic-bucket/${storageKey}`, metadata: {
      storageProvider: 'r2', storageBucket: 'synthetic-bucket', storageKey,
      originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24,
      checksumSha256: 'synthetic-checksum',
    } };
    const deleteProofFile = vi.fn(async () => { throw new Error('Synthetic R2 deletion unavailable'); });
    const events = db.getRepository(StopEvent);
    Object.assign(f.service, {
      proofStorage: { saveProofFile: vi.fn(async () => stored), deleteProofFile, planProofFile: vi.fn(() => stored) },
      stopEvents: { create: (value: Record<string, unknown>) => events.create({
        ...value, eventType: 'X'.repeat(60),
      }) },
    });
    await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor)).rejects.toThrow('operator review');
    expect(deleteProofFile).toHaveBeenCalledTimes(1);
    expect(f.audit.record).not.toHaveBeenCalled();
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try { expect(await fresh.getRepository(ProofArtifact).countBy({ uri: stored.uri })).toBe(0); }
    finally { await fresh.destroy(); }
  });

  it('does not delete a proof whose commit may have succeeded', async () => {
    const f = await stopFixture();
    const storageKey = `${f.organization.id}/${f.stop.id}/123-12345678-1234-1234-1234-123456789abc-receipt.pdf`;
    const stored = { uri: `r2://synthetic-bucket/${storageKey}`, metadata: {
      storageProvider: 'r2', storageBucket: 'synthetic-bucket', storageKey,
      originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24,
      checksumSha256: 'synthetic-checksum',
    } };
    const deleteProofFile = vi.fn();
    Object.assign(f.service, { proofStorage: { saveProofFile: vi.fn(async () => stored), deleteProofFile, planProofFile: vi.fn(() => stored) } });
    const original = f.service.withActiveStopMutation.bind(f.service);
    let transactions = 0;
    f.service.withActiveStopMutation = async (...args: any[]) => {
      const result = await original(...args);
      transactions += 1;
      if (transactions !== 2) return result;
      throw new Error('Synthetic commit outcome unknown');
    };
    await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor)).rejects.toThrow('operator review');
    expect(deleteProofFile).not.toHaveBeenCalled();
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try { expect(await fresh.getRepository(ProofArtifact).countBy({ uri: stored.uri })).toBe(1); }
    finally { await fresh.destroy(); }
  });

  it('does not delete an uploaded proof when database reference readback is unavailable', async () => {
    const f = await stopFixture();
    const storageKey = `${f.organization.id}/${f.stop.id}/123-12345678-1234-1234-1234-123456789abc-receipt.pdf`;
    const stored = { uri: `r2://synthetic-bucket/${storageKey}`, metadata: {
      storageProvider: 'r2', storageBucket: 'synthetic-bucket', storageKey,
      originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24,
      checksumSha256: 'synthetic-checksum',
    } };
    const deleteProofFile = vi.fn();
    const events = db.getRepository(StopEvent);
    Object.assign(f.service, {
      proofStorage: { saveProofFile: vi.fn(async () => stored), deleteProofFile, planProofFile: vi.fn(() => stored) },
      stopEvents: { create: (value: Record<string, unknown>) => events.create({
        ...value, eventType: 'X'.repeat(60),
      }) },
    });
    vi.spyOn(f.service.proofs, 'findOne').mockRejectedValue(new Error('Synthetic readback unavailable'));
    await expect(f.service.addProofFile(f.stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor)).rejects.toThrow('operator review');
    expect(deleteProofFile).not.toHaveBeenCalled();
  });

  it.each(['message', 'exception'])('does not write an in-flight %s after suspension wins', async (kind) => {
    const f = await stopFixture();
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const reachedPrecheck = new Promise<void>((resolve) => { entered = resolve; });
    const original = f.service.getAccessibleRoute.bind(f.service);
    f.service.getAccessibleRoute = async (...args: any[]) => {
      const route = await original(...args);
      entered();
      await gate;
      return route;
    };
    const action = kind === 'message'
      ? f.service.createRouteMessage(f.route.id, { body: 'Synthetic dispatch note' }, f.actor)
      : f.service.createException({ routeId: f.route.id, code: 'SYNTHETIC',
        message: 'Synthetic exception' }, f.actor);
    await reachedPrecheck;
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await writer.manager.getRepository(Access).save({
        organizationId: f.organization.id, status: 'suspended', version: 1,
      });
      resume();
      expect(await Promise.race([
        action.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      await expect(action).rejects.toThrow('Customer service is unavailable');
    } finally {
      resume();
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(RouteRunMessage).countBy({ routeId: f.route.id })).toBe(0);
      expect(await fresh.getRepository(DispatchException).countBy({ routeId: f.route.id })).toBe(0);
    } finally { await fresh.destroy(); }
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it.each(['read receipt', 'exception resolution'])(
    'does not commit an in-flight %s after suspension wins', async (kind) => {
      const f = await stopFixture();
      const message = await db.getRepository(RouteRunMessage).save({
        organizationId: f.organization.id, routeId: f.route.id,
        senderRole: 'DRIVER', body: 'Synthetic driver reply',
      });
      const exception = await db.getRepository(DispatchException).save({
        organizationId: f.organization.id, routeId: f.route.id,
        code: 'SYNTHETIC', message: 'Synthetic exception', status: 'OPEN',
      });
      let resume!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => { resume = resolve; });
      const reachedPrecheck = new Promise<void>((resolve) => { entered = resolve; });
      const original = f.service.getAccessibleRoute.bind(f.service);
      f.service.getAccessibleRoute = async (...args: any[]) => {
        const route = await original(...args);
        entered();
        await gate;
        return route;
      };
      const action = kind === 'read receipt'
        ? f.service.markRouteMessagesRead(f.route.id, [message.id], f.actor)
        : f.service.resolveException(exception.id, f.actor, 'RESOLVED');
      await reachedPrecheck;
      const writer = db.createQueryRunner();
      await writer.connect();
      await writer.startTransaction();
      try {
        await writer.manager.getRepository(Organization).findOne({
          where: { id: f.organization.id }, lock: { mode: 'pessimistic_write' },
        });
        await writer.manager.getRepository(Access).save({
          organizationId: f.organization.id, status: 'suspended', version: 1,
        });
        resume();
        expect(await Promise.race([
          action.then(() => 'settled', () => 'settled'),
          new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
        ])).toBe('waiting');
        await writer.commitTransaction();
        await expect(action).rejects.toThrow('Customer service is unavailable');
      } finally {
        resume();
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        await writer.release();
      }
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(RouteRunMessage).findOneByOrFail({ id: message.id }))
          .toMatchObject({ readByDispatchAt: null });
        expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: exception.id }))
          .toMatchObject({ status: 'OPEN', resolvedAt: null });
      } finally { await fresh.destroy(); }
    },
  );

  it('denies suspended message receipts and exception resolution without writes', async () => {
    const f = await stopFixture();
    const message = await db.getRepository(RouteRunMessage).save({
      organizationId: f.organization.id, routeId: f.route.id,
      senderRole: 'DRIVER', body: 'Synthetic driver message',
    });
    const exception = await db.getRepository(DispatchException).save({
      organizationId: f.organization.id, routeId: f.route.id,
      code: 'SYNTHETIC', message: 'Synthetic exception', status: 'OPEN',
    });
    const webhook = vi.fn();
    Object.assign(f.service, { platformService: { dispatchWebhookEvent: webhook } });
    await db.getRepository(Access).save({
      organizationId: f.organization.id, status: 'suspended', version: 1,
    });
    await expect(f.service.markRouteMessagesRead(f.route.id, [message.id], f.actor))
      .rejects.toThrow('Customer service is unavailable');
    await expect(f.service.resolveException(exception.id, f.actor, 'RESOLVED'))
      .rejects.toThrow('Customer service is unavailable');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(RouteRunMessage).findOneByOrFail({ id: message.id }))
        .toMatchObject({ readByDispatchAt: null });
      expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: exception.id }))
        .toMatchObject({ status: 'OPEN', resolvedAt: null });
    } finally { await fresh.destroy(); }
    expect(webhook).not.toHaveBeenCalled();
  });

  it('retains active message and exception behavior with route/tenant integrity', async () => {
    const f = await stopFixture();
    const sent = await f.service.createRouteMessage(f.route.id, {
      body: 'Synthetic dispatch note', routeRunStopId: f.stop.id,
    }, f.actor);
    const driverMessage = await db.getRepository(RouteRunMessage).save({
      organizationId: f.organization.id, routeId: f.route.id,
      senderRole: 'DRIVER', body: 'Synthetic driver reply',
    });
    const later = await db.getRepository(RouteRunMessage).save({
      organizationId: f.organization.id, routeId: f.route.id, senderRole: 'DRIVER', body: 'Arrived after render',
    });
    const mark = () => f.service.markRouteMessagesRead(f.route.id, [driverMessage.id, driverMessage.id], f.actor);
    await expect(mark()).resolves.toMatchObject({ unreadCount: 1 });
    const receipts = db.getRepository(RouteRunMessage);
    const first = (await receipts.findOneByOrFail({ id: driverMessage.id })).readByDispatchAt;
    expect(first).toBeInstanceOf(Date);
    await expect(mark()).resolves.toMatchObject({ unreadCount: 1 });
    expect((await receipts.findOneByOrFail({ id: driverMessage.id })).readByDispatchAt).toEqual(first);
    expect((await receipts.findOneByOrFail({ id: later.id })).readByDispatchAt).toBeNull();
    await expect(f.service.markRouteMessagesRead(f.route.id, [later.id], f.actor))
      .resolves.toMatchObject({ unreadCount: 0 });
    const opened = await f.service.createException({
      routeId: f.route.id, routeRunStopId: f.stop.id,
      code: 'SYNTHETIC', message: 'Synthetic exception',
    }, f.actor);
    await expect(f.service.resolveException(opened.exception.id, f.actor, 'RESOLVED'))
      .resolves.toMatchObject({ exception: { status: 'RESOLVED' } });
    const otherRoute = await db.getRepository(Route).save({
      organizationId: f.organization.id, vehicleId: f.vehicle.id,
      driverId: randomUUID(), jobIds: [], jobCount: 1, routeData: verifiedRouteData,
    });
    await expect(f.service.createException({
      routeId: otherRoute.id, routeRunStopId: f.stop.id,
      code: 'INVALID', message: 'Mismatched route and stop',
    }, f.actor)).rejects.toThrow('does not belong');
    const foreign = await fixture();
    await expect(f.service.createRouteMessage(f.route.id, { body: 'Foreign message' }, foreign.actor))
      .rejects.toThrow();

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(RouteRunMessage).findOneByOrFail({ id: sent.message.id }))
        .toMatchObject({ body: 'Synthetic dispatch note', routeRunStopId: f.stop.id,
          organizationId: f.organization.id });
      expect(await fresh.getRepository(RouteRunMessage).findOneByOrFail({ id: driverMessage.id }))
        .toMatchObject({ readByDispatchAt: expect.any(Date) });
      expect(await fresh.getRepository(DispatchException).findOneByOrFail({ id: opened.exception.id }))
        .toMatchObject({ routeId: f.route.id, routeRunStopId: f.stop.id,
          organizationId: f.organization.id, status: 'RESOLVED', resolvedAt: expect.any(Date) });
      expect(await fresh.getRepository(DispatchException).countBy({ routeId: otherRoute.id })).toBe(0);
    } finally { await fresh.destroy(); }
  });
});
