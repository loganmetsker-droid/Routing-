import { randomUUID } from 'node:crypto';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('domain mutations stage webhook deliveries atomically', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `trovan6_domain_outbox_${randomUUID().replace(/-/g, '')}`;
  const entities: any[] = [];
  let db: DataSource;
  let receiver: Server;
  let receiverUrl: string;
  const received: any[] = [];
  let ApiKey: any; let Endpoint: any; let Delivery: any;
  let Organization: any; let Access: any; let Job: any; let Customer: any;
  let Route: any; let Vehicle: any; let Driver: any; let RouteAssignment: any;
  let RouteRunStop: any; let StopEvent: any; let DispatchException: any;
  let ProofArtifact: any; let ProofUploadIntent: any;
  let PlatformService: any; let JobsService: any; let RouteRunsService: any;

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname) || process.env.NODE_ENV !== 'test') {
      throw new Error('Use an isolated local trovan6_audit_* test database only');
    }
    ApiKey = compiled('modules/platform/entities/api-key.entity.js').ApiKey;
    Endpoint = compiled('modules/platform/entities/webhook-endpoint.entity.js').WebhookEndpoint;
    Delivery = compiled('modules/platform/entities/webhook-delivery.entity.js').WebhookDelivery;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    RouteAssignment = compiled('modules/dispatch/entities/route-assignment.entity.js').RouteAssignment;
    RouteRunStop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    StopEvent = compiled('modules/dispatch/entities/stop-event.entity.js').StopEvent;
    DispatchException = compiled('modules/dispatch/entities/dispatch-exception.entity.js').DispatchException;
    ProofArtifact = compiled('modules/dispatch/entities/proof-artifact.entity.js').ProofArtifact;
    ProofUploadIntent = compiled('modules/dispatch/entities/proof-upload-intent.entity.js').ProofUploadIntent;
    PlatformService = compiled('modules/platform/platform.service.js').PlatformService;
    JobsService = compiled('modules/jobs/jobs.service.js').JobsService;
    RouteRunsService = compiled('modules/dispatch/route-runs.service.js').RouteRunsService;
    const Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    entities.push(ApiKey, Endpoint, Delivery, Organization, Access, Job, Customer, Route, Vehicle, Driver, Shift,
      RouteAssignment, RouteRunStop, StopEvent, DispatchException, ProofArtifact, ProofUploadIntent);
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
    receiver = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        response.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/webhook`;
  });

  afterAll(async () => {
    if (receiver?.listening) await new Promise<void>((resolve) => receiver.close(() => resolve()));
    if (db?.isInitialized) await db.destroy();
  });

  function platform(connection = db) {
    return new PlatformService(connection.getRepository(ApiKey), connection.getRepository(Endpoint),
      connection.getRepository(Delivery), { get: (_: string, fallback: unknown) => fallback });
  }

  async function tenant(subscribedEvents: string[] = ['*']) {
    const organization = await db.getRepository(Organization).save({ name: 'Synthetic outbox customer', slug: randomUUID() });
    const endpoint = await db.getRepository(Endpoint).save({
      organizationId: organization.id, name: 'Synthetic receiver', url: receiverUrl,
      signingSecret: 'synthetic-outbox-secret', subscribedEvents, status: 'ACTIVE',
    });
    return { organization, endpoint, actor: { userId: randomUUID(), organizationId: organization.id,
      roles: ['DISPATCHER'] } };
  }

  function jobs(service = platform()) {
    const queue = { add: vi.fn(async () => undefined), getJob: vi.fn(async () => null) };
    return { queue, service: new JobsService(db.getRepository(Job), db.getRepository(Customer), queue, service) };
  }

  async function routeRun(organizationId: string, sender = platform(), jobCount = 1) {
    const vehicle = await db.getRepository(Vehicle).save({ organizationId,
      make: 'Synthetic', model: 'Van', year: 2026, licensePlate: randomUUID().slice(0, 18) });
    const driver = await db.getRepository(Driver).save({
      organizationId, firstName: 'Synthetic', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550000000',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2028-01-01T00:00:00Z'),
      employmentStatus: 'active', status: 'available',
    });
    const jobIds = Array.from({ length: jobCount }, () => randomUUID());
    const route = await db.getRepository(Route).save({
      organizationId, driverId: driver.id, vehicleId: vehicle.id, jobIds, jobCount,
      plannedStart: new Date(), totalDurationMinutes: 30,
      routeData: { data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
        solvedDurationSeconds: 1800,
        cargoInputs: testCargoInputs(jobIds, organizationId),
        planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } } },
    });
    await db.getRepository(Job).save(jobIds.map((id) => ({
      ...confirmedTestJob(id, organizationId), ...draft(), pickupAddress: '', assignedRouteId: route.id, status: 'scheduled',
    })));
    const stop = await db.getRepository(RouteRunStop).save({
      organizationId, routeId: route.id, jobId: jobIds[0], jobStopId: randomUUID(),
      stopSequence: 1, status: 'DISPATCHED', proofRequired: false,
    });
    const audit = { record: vi.fn() };
    const service = new RouteRunsService(db.getRepository(Route), db.getRepository(RouteRunStop),
      db.getRepository(RouteAssignment), db.getRepository(StopEvent), db.getRepository(DispatchException),
      db.getRepository(ProofArtifact), audit);
    Object.assign(service, { platformService: sender });
    return { route, stop, vehicle, audit, service };
  }

  function draft() {
    return { customerName: 'Synthetic outbox job', pickupAddress: '100 Test Street',
      deliveryAddress: '200 Test Street', timeWindowStart: '2030-01-01T10:00:00.000Z',
      timeWindowEnd: '2030-01-01T11:00:00.000Z' };
  }

  async function freshRead<T>(read: (fresh: DataSource) => Promise<T>): Promise<T> {
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try { return await read(fresh); }
    finally { await fresh.destroy(); }
  }

  it('commits job creation and updates with queued, masked events, then drains them after commit', async () => {
    received.length = 0;
    const f = await tenant(['job.created', 'job.updated']);
    const sender = platform();
    const { service } = jobs(sender);
    const created = await service.create(draft(), f.actor);
    await service.update(created.id, { notes: 'Approved edit' }, f.actor);

    const state = await freshRead(async (fresh) => ({
      jobs: await fresh.getRepository(Job).find({ where: { organizationId: f.organization.id } }),
      deliveries: await fresh.getRepository(Delivery).find({ where: { organizationId: f.organization.id },
        order: { createdAt: 'ASC' } }),
    }));
    expect(state.jobs).toMatchObject([{ id: created.id, notes: 'Approved edit' }]);
    expect(state.deliveries.map((item: any) => item.eventType)).toEqual(['job.created', 'job.updated']);
    expect(state.deliveries.map((item: any) => item.status)).toEqual(['PENDING', 'PENDING']);
    expect(state.deliveries[0].payload.job.id).toBe(created.id);
    expect(state.deliveries[1].payload.job.notes).toBe('Approved edit');
    expect(state.deliveries.every((item: any) =>
      item.payload.job.routingRequirements.site.accessCode === undefined)).toBe(true);
    expect(received).toHaveLength(0);

    const restarted = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await platform(restarted).drainPendingWebhookDeliveries()).toBe(1);
      expect(await platform(restarted).drainPendingWebhookDeliveries()).toBe(1);
    } finally { await restarted.destroy(); }
    expect(received.map((item) => item.type)).toEqual(['job.created', 'job.updated']);
    expect(received.every((item) => item.data.job.id === created.id)).toBe(true);
  });

  it('keeps a staged job and webhook invisible to another connection until their transaction commits', async () => {
    received.length = 0;
    const f = await tenant(['job.created']);
    const sender = platform();
    const original = sender.dispatchWebhookEvent.bind(sender);
    let reached!: () => void; let resume!: () => void;
    const staged = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    sender.dispatchWebhookEvent = async (...args: any[]) => {
      const result = await original(...args);
      reached();
      await gate;
      return result;
    };
    const { service } = jobs(sender);
    const creation = service.create(draft(), f.actor);
    try {
      await staged;
      const before = await freshRead(async (fresh) => ({
        jobs: await fresh.getRepository(Job).count({ where: { organizationId: f.organization.id } }),
        deliveries: await fresh.getRepository(Delivery).count({ where: { organizationId: f.organization.id } }),
      }));
      expect(before).toEqual({ jobs: 0, deliveries: 0 });
      expect(received).toHaveLength(0);
    } finally { resume(); }
    const created = await creation;
    expect(await freshRead(async (fresh) => ({
      jobs: await fresh.getRepository(Job).count({ where: { organizationId: f.organization.id } }),
      deliveries: await fresh.getRepository(Delivery).count({ where: { organizationId: f.organization.id } }),
    }))).toEqual({ jobs: 1, deliveries: 1 });
    expect(created.organizationId).toBe(f.organization.id);
    expect(await platform().drainPendingWebhookDeliveries()).toBe(1);
  });

  it('rolls back a job create rather than committing without an event when the backlog is full', async () => {
    const f = await tenant(['job.created']);
    await db.getRepository(Delivery).insert(Array.from({ length: 500 }, () => ({
      organizationId: f.organization.id, endpointId: f.endpoint.id, eventType: 'job.created',
      status: 'PENDING', payload: {},
    })));
    const { service, queue } = jobs();
    await expect(service.create(draft(), f.actor)).rejects.toThrow('Webhook backlog is full');
    const state = await freshRead(async (fresh) => ({
      jobs: await fresh.getRepository(Job).count({ where: { organizationId: f.organization.id } }),
      deliveries: await fresh.getRepository(Delivery).count({ where: { organizationId: f.organization.id } }),
    }));
    expect(state).toEqual({ jobs: 0, deliveries: 500 });
    expect(queue.add).not.toHaveBeenCalled();
    // Keep this synthetic cap fixture from being picked up by the later drain test.
    await db.getRepository(Delivery).update({ organizationId: f.organization.id }, { status: 'SKIPPED' });
  });

  it('admits only one of two concurrent job writes when one backlog slot remains', async () => {
    const f = await tenant(['job.created']);
    await db.getRepository(Delivery).insert(Array.from({ length: 499 }, () => ({
      organizationId: f.organization.id, endpointId: f.endpoint.id, eventType: 'job.created',
      status: 'PENDING', payload: {},
    })));
    const { service, queue } = jobs();
    const results = await Promise.allSettled([
      service.create({ ...draft(), customerName: 'First competing write' }, f.actor),
      service.create({ ...draft(), customerName: 'Second competing write' }, f.actor),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const state = await freshRead(async (fresh) => ({
      jobs: await fresh.getRepository(Job).count({ where: { organizationId: f.organization.id } }),
      deliveries: await fresh.getRepository(Delivery).count({ where: {
        organizationId: f.organization.id, status: 'PENDING',
      } }),
    }));
    expect(state).toEqual({ jobs: 1, deliveries: 500 });
    expect(queue.add).toHaveBeenCalledTimes(1);
    await db.getRepository(Delivery).update({ organizationId: f.organization.id }, { status: 'SKIPPED' });
  });

  it('stages route, stop, proof, and exception events with their durable writes', async () => {
    received.length = 0;
    const f = await tenant();
    const sender = platform();
    const { route, stop, service } = await routeRun(f.organization.id, sender, 3);
    const failedStop = await db.getRepository(RouteRunStop).save({
      organizationId: f.organization.id, routeId: route.id, jobId: route.jobIds[1], jobStopId: randomUUID(),
      stopSequence: 2, status: 'DISPATCHED', proofRequired: false,
    });
    const rescheduledStop = await db.getRepository(RouteRunStop).save({
      organizationId: f.organization.id, routeId: route.id, jobId: route.jobIds[2], jobStopId: randomUUID(),
      stopSequence: 3, status: 'DISPATCHED', proofRequired: false,
    });
    await service.dispatchRoute(route.id, {}, f.actor);
    await service.startRoute(route.id, f.actor);
    await service.markArrived(stop.id, f.actor);
    await service.addProof(stop.id, { type: 'SIGNATURE', uri: 'inline-signature', metadata: {
      signerName: 'Synthetic recipient', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.8 }]],
    } }, f.actor);
    const storageKey = `${f.organization.id}/${stop.id}/synthetic-proof.pdf`;
    const planned = { uri: `r2://synthetic-bucket/${storageKey}`, metadata: {
      storageProvider: 'r2', storageKey, storageBucket: 'synthetic-bucket',
      originalName: 'receipt.pdf', mimeType: 'application/pdf', size: 24,
    } };
    Object.assign(service, { proofStorage: {
      planProofFile: vi.fn(() => planned), saveProofFile: vi.fn(async () => planned),
    } });
    await service.addProofFile(stop.id, { type: 'DOCUMENT' }, {
      originalname: 'receipt.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor);
    const opened = await service.createException({ routeId: route.id, code: 'SYNTHETIC',
      message: 'Synthetic follow-up' }, f.actor);
    await service.resolveException(opened.exception.id, f.actor);
    await service.markServiced(stop.id, f.actor);
    await service.failStop(failedStop.id, 'Synthetic failed stop', f.actor);
    await service.rescheduleStop(rescheduledStop.id, 'Synthetic reschedule', f.actor);
    await service.completeRoute(route.id, f.actor);

    const state = await freshRead(async (fresh) => ({
      route: await fresh.getRepository(Route).findOneByOrFail({ id: route.id }),
      stop: await fresh.getRepository(RouteRunStop).findOneByOrFail({ id: stop.id }),
      proofs: await fresh.getRepository(ProofArtifact).find({ where: { organizationId: f.organization.id } }),
      intent: await fresh.getRepository(ProofUploadIntent).findOneByOrFail({ storageUri: planned.uri }),
      exception: await fresh.getRepository(DispatchException).findOneByOrFail({ id: opened.exception.id }),
      deliveries: await fresh.getRepository(Delivery).find({ where: { organizationId: f.organization.id },
        order: { createdAt: 'ASC' } }),
    }));
    expect(state.route.status).toBe('completed');
    expect(state.stop.status).toBe('SERVICED');
    expect(state.proofs).toHaveLength(2);
    expect(state.intent).toMatchObject({ status: 'completed', organizationId: f.organization.id });
    expect(state.exception.status).toBe('RESOLVED');
    expect(state.deliveries.map((item: any) => item.eventType).sort()).toEqual([
      'route.published', 'route-run.started', 'stop.arrived', 'proof.captured', 'proof.captured',
      'exception.opened', 'exception.resolved', 'stop.serviced', 'stop.failed',
      'exception.opened', 'route-run.completed',
    ].sort());
    expect(state.deliveries.every((item: any) => item.status === 'PENDING')).toBe(true);
    expect(received).toHaveLength(0);
    for (let index = 0; index < state.deliveries.length; index += 1) {
      expect(await sender.drainPendingWebhookDeliveries()).toBe(1);
    }
    expect(received.map((item) => item.type).sort()).toEqual(
      state.deliveries.map((item: any) => item.eventType).sort());
  });

  it('rolls back a route start when its webhook event cannot be staged', async () => {
    const f = await tenant(['route-run.started']);
    const { route, service, audit } = await routeRun(f.organization.id);
    await db.getRepository(Delivery).insert(Array.from({ length: 500 }, () => ({
      organizationId: f.organization.id, endpointId: f.endpoint.id, eventType: 'route-run.started',
      status: 'PENDING', payload: {},
    })));
    await expect(service.startRoute(route.id, f.actor)).rejects.toThrow('Webhook backlog is full');
    const state = await freshRead(async (fresh) => ({
      route: await fresh.getRepository(Route).findOneByOrFail({ id: route.id }),
      deliveries: await fresh.getRepository(Delivery).count({ where: { organizationId: f.organization.id } }),
    }));
    expect(state.route.status).toBe('planned');
    expect(state.deliveries).toBe(500);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('rolls back file-proof state and cleans the exact stored object when event staging rejects it', async () => {
    const f = await tenant(['proof.captured']);
    const { stop, service } = await routeRun(f.organization.id);
    await db.getRepository(Delivery).insert(Array.from({ length: 500 }, () => ({
      organizationId: f.organization.id, endpointId: f.endpoint.id, eventType: 'proof.captured',
      status: 'PENDING', payload: {},
    })));
    const storageKey = `${f.organization.id}/${stop.id}/backlog-proof.pdf`;
    const planned = { uri: `r2://synthetic-bucket/${storageKey}`, metadata: {
      storageProvider: 'r2', storageKey, storageBucket: 'synthetic-bucket',
      originalName: 'backlog-proof.pdf', mimeType: 'application/pdf', size: 24,
    } };
    const deleteProofFile = vi.fn(async () => undefined);
    Object.assign(service, { proofStorage: {
      planProofFile: vi.fn(() => planned), saveProofFile: vi.fn(async () => planned), deleteProofFile,
    } });
    await expect(service.addProofFile(stop.id, { type: 'DOCUMENT' }, {
      originalname: 'backlog-proof.pdf', mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
    }, f.actor)).rejects.toThrow('Webhook backlog is full');
    const state = await freshRead(async (fresh) => ({
      proofs: await fresh.getRepository(ProofArtifact).count({ where: { routeRunStopId: stop.id } }),
      events: await fresh.getRepository(StopEvent).count({ where: { routeRunStopId: stop.id } }),
      intent: await fresh.getRepository(ProofUploadIntent).findOneByOrFail({ storageUri: planned.uri }),
      deliveries: await fresh.getRepository(Delivery).count({ where: { organizationId: f.organization.id } }),
    }));
    expect(state.proofs).toBe(0);
    expect(state.events).toBe(0);
    expect(state.intent.status).toBe('cleaned');
    expect(state.deliveries).toBe(500);
    expect(deleteProofFile).toHaveBeenCalledWith(planned, {
      organizationId: f.organization.id, routeRunStopId: stop.id,
    });
  });
});
