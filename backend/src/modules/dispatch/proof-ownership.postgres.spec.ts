import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Proof and stop-event ownership with PostgreSQL and authenticated HTTP', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_proof_ownership';
  const secret = 'synthetic-proof-ownership-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  let db: DataSource; let app: INestApplication; let entities: any[];
  let Route: any; let Stop: any; let Assignment: any; let Event: any; let Exception: any;
  let Proof: any; let Message: any; let Vehicle: any; let Driver: any; let Shift: any; let Telemetry: any;
  let User: any; let Session: any; let Membership: any; let Organization: any;
  let RouteRunsService: any; let MetricsService: any;
  const audit = { record: vi.fn() };
  const routes = (connection = db) => new RouteRunsService(
    connection.getRepository(Route), connection.getRepository(Stop), connection.getRepository(Assignment),
    connection.getRepository(Event), connection.getRepository(Exception), connection.getRepository(Proof),
    audit, connection.getRepository(Driver), undefined, undefined, undefined, undefined, undefined, undefined,
    connection.getRepository(Message),
  );
  const metrics = (connection = db) => new MetricsService(
    ...[Vehicle, Telemetry, Shift, Driver, Route, Stop, Exception, Proof].map((entity) => connection.getRepository(entity)),
  );

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    Stop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
    Assignment = compiled('modules/dispatch/entities/route-assignment.entity.js').RouteAssignment;
    Event = compiled('modules/dispatch/entities/stop-event.entity.js').StopEvent;
    Exception = compiled('modules/dispatch/entities/dispatch-exception.entity.js').DispatchException;
    Proof = compiled('modules/dispatch/entities/proof-artifact.entity.js').ProofArtifact;
    Message = compiled('modules/dispatch/entities/route-run-message.entity.js').RouteRunMessage;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    Telemetry = compiled('modules/tracking/entities/telemetry.entity.js').Telemetry;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    RouteRunsService = compiled('modules/dispatch/route-runs.service.js').RouteRunsService;
    MetricsService = compiled('modules/metrics/metrics.service.js').MetricsService;
    const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    const Intent = compiled('modules/dispatch/entities/proof-upload-intent.entity.js').ProofUploadIntent;
    const Capture = compiled('modules/dispatch/entities/proof-capture-action.entity.js').ProofCaptureAction;
    entities = [Organization, Route, Stop, Assignment, Event, Exception, Proof, Message, Vehicle, Driver, Shift, Telemetry, User, Session, Membership, Access, Intent, Capture];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_proof_ownership');
    await db.synchronize();
    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const RolesGuard = compiled('common/guards/roles.guard.js').RolesGuard;
    const config = { get: (key: string, fallback?: unknown) => key === 'JWT_SECRET' ? secret : fallback };
    const analytics = metrics();
    const module = await Test.createTestingModule({ controllers: [
      compiled('modules/dispatch/route-runs.controller.js').RouteRunsController,
      compiled('modules/metrics/metrics.controller.js').MetricsController,
    ], providers: [
      { provide: RouteRunsService, useValue: routes() },
      // Exercise the real analytics query without the unrelated global Prometheus startup scan.
      { provide: MetricsService, useValue: { getAnalyticsOverview: analytics.getAnalyticsOverview.bind(analytics) } },
      { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
      { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
      { provide: APP_GUARD, useFactory: (reflector: Reflector) => new RolesGuard(reflector), inject: [Reflector] },
    ] }).compile();
    app = module.createNestApplication();
    // Local fault injection only. Drop the connection either before Nest
    // handles the request or as it writes its already committed 201.
    app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
      const drop = req.headers['x-test-drop-proof'];
      if (drop === 'before') return res.destroy();
      if (drop === 'after') res.end = () => res.destroy();
      next();
    });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  async function fixture() {
    const organization = await db.getRepository(Organization).save({ name: 'Synthetic proof customer', slug: randomUUID() });
    const own = { organizationId: organization.id, roles: ['DISPATCHER'] };
    const foreign = { organizationId: randomUUID(), roles: ['DISPATCHER'] };
    const route = await db.getRepository(Route).save({ organizationId: own.organizationId,
      jobIds: [], status: 'in_progress', workflowStatus: 'in_progress' });
    const stop = await db.getRepository(Stop).save({ organizationId: own.organizationId,
      routeId: route.id, jobId: randomUUID(), jobStopId: randomUUID(), stopSequence: 1,
      proofRequired: true, status: 'ARRIVED' });
    return { own, foreign, route, stop };
  }
  async function proof(stopId: string, organizationId: string | null, type = 'SIGNATURE') {
    return db.getRepository(Proof).save({ organizationId, routeRunStopId: stopId, type,
      uri: type.endsWith('_DECISION') ? 'proof-decision' : 'inline-signature', createdByUserId: null,
      metadata: { signerName: 'PRIVATE PROOF OWNER', required: false,
        ...(type === 'SIGNATURE' ? { strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.8 }]] } : {}) } });
  }
  async function event(stopId: string, organizationId: string | null) {
    return db.getRepository(Event).save({ organizationId, routeRunStopId: stopId,
      eventType: 'NOTE_ADDED', payload: { note: 'PRIVATE EVENT OWNER' } });
  }
  async function identity(organizationId: string, role: string | string[] = 'DISPATCHER') {
    const roles = Array.isArray(role) ? role : [role];
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', isActive: true });
    await db.getRepository(Membership).save({ userId: user.id, organizationId,
      role: roles[0], roles });
    return { user, organizationId, roles };
  }
  async function session(principal: Awaited<ReturnType<typeof identity>>) {
    const saved = await db.getRepository(Session).save({ userId: principal.user.id, email: principal.user.email,
      organizationId: principal.organizationId, roles: principal.roles });
    return signer.sign({ sub: principal.user.id, email: principal.user.email, sid: saved.id,
      organizationId: principal.organizationId, roles: principal.roles }, { expiresIn: '1h' });
  }

  it.each(['foreign', 'unowned'].flatMap((kind) => ['proofs', 'timeline', 'detail'].map((mode) => [kind, mode])))
  ('excludes %s evidence from %s reads', async (kind, mode) => {
    const f = await fixture(); const wrongOrg = kind === 'foreign' ? f.foreign.organizationId : null;
    await proof(f.stop.id, wrongOrg); await event(f.stop.id, wrongOrg);
    if (mode === 'proofs') {
      expect((await routes().getStopProofs(f.stop.id, f.own)).proofs).toEqual([]);
      return;
    }
    if (mode === 'timeline') {
      expect((await routes().getStopTimeline(f.stop.id, f.own)).events).toEqual([]);
      return;
    }
    const detail = await routes().detail(f.route.id, f.own);
    expect(detail.proofArtifacts).toEqual([]); expect(detail.stopEvents).toEqual([]);
    expect(detail.stops[0].proofStatus).toMatchObject({ signatureCaptured: false, requiredProofComplete: false });
    expect(JSON.stringify(detail)).not.toContain('PRIVATE');
  });

  it('retains same-organization evidence, excludes other stops, and preserves order', async () => {
    const f = await fixture(); const first = await proof(f.stop.id, f.own.organizationId);
    const second = await proof(f.stop.id, f.own.organizationId, 'BOL');
    await db.getRepository(Proof).update(first.id, { createdAt: new Date('2020-01-01') });
    await proof(randomUUID(), f.own.organizationId);
    const ownedEvent = await event(f.stop.id, f.own.organizationId);
    const detail = await routes().detail(f.route.id, f.own);
    expect(detail.proofArtifacts.map((p: any) => p.id)).toEqual([first.id, second.id]);
    expect(detail.stopEvents.map((e: any) => e.id)).toEqual([ownedEvent.id]);
    expect(detail.stops[0].proofStatus).toMatchObject({ signatureCaptured: true, requiredProofComplete: true, proofCount: 2 });
  });

  it.each(['foreign', 'unowned'])('does not allow %s signature evidence to satisfy the existing completion guard', async (kind) => {
    const f = await fixture(); await proof(f.stop.id, kind === 'foreign' ? f.foreign.organizationId : null);
    await expect(routes().markServiced(f.stop.id, f.own)).rejects.toThrow('Signature proof is required');
    expect(await db.getRepository(Stop).findOneByOrFail({ id: f.stop.id }))
      .toMatchObject({ status: 'ARRIVED', actualDeparture: null });
    expect(await db.getRepository(Event).countBy({ routeRunStopId: f.stop.id })).toBe(0);
  });

  it('allows completion with owned signature proof and persists the scoped event', async () => {
    const f = await fixture(); await proof(f.stop.id, f.own.organizationId);
    await routes().markServiced(f.stop.id, f.own);
    expect((await db.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).status).toBe('SERVICED');
    expect(await db.getRepository(Event).findOneByOrFail({ routeRunStopId: f.stop.id }))
      .toMatchObject({ organizationId: f.own.organizationId, eventType: 'SERVICED' });
  });

  it.each(['BOL', 'DOCUMENTS'].flatMap((type) => ['foreign', 'unowned'].map((kind) => [type, kind])))
  ('does not adopt a %s %s decision record when recording an owned decision', async (type, kind) => {
    const f = await fixture();
    const other = await proof(f.stop.id, kind === 'foreign' ? f.foreign.organizationId : null, `${type}_DECISION`);
    const result = await routes().recordProofDecision(f.stop.id, { type, required: false, reason: 'Owned decision' }, f.own);
    expect(result.proof.id).not.toBe(other.id);
    expect(await db.getRepository(Proof).findOneByOrFail({ id: other.id })).toEqual(other);
    const retry = await routes().recordProofDecision(f.stop.id, { type, required: false, reason: 'Owned correction' }, f.own);
    expect(retry.proof.id).toBe(result.proof.id);
    expect((await routes().getStopProofs(f.stop.id, f.own)).proofs.map((p: any) => p.id)).toEqual([result.proof.id]);
  });

  it.each(['foreign', 'unowned'])('excludes %s proof associations from organization analytics', async (kind) => {
    const f = await fixture(); await db.getRepository(Stop).update(f.stop.id, { status: 'SERVICED' });
    await proof(f.stop.id, kind === 'foreign' ? f.foreign.organizationId : null);
    const result = await metrics().getAnalyticsOverview(f.own.organizationId);
    expect(result.serviceLevel.proofCaptureRate).toBe(0);
    expect(result.workload).toMatchObject({ totalStops: 1, servicedStops: 1 });
    await proof(f.stop.id, f.own.organizationId);
    expect((await metrics().getAnalyticsOverview(f.own.organizationId)).serviceLevel.proofCaptureRate).toBe(100);
  });

  it('keeps owned proof on a foreign stop out of the organization aggregate', async () => {
    const f = await fixture(); await db.getRepository(Stop).update(f.stop.id, { organizationId: f.foreign.organizationId });
    await proof(f.stop.id, f.own.organizationId);
    const result = await metrics().getAnalyticsOverview(f.own.organizationId);
    expect(result.serviceLevel.proofCaptureRate).toBe(0); expect(result.workload.totalStops).toBe(0);
  });

  it('serves tenant-scoped analytics through real session/role guards and fresh-session readback', async () => {
    const f = await fixture();
    await db.getRepository(Stop).update(f.stop.id, { status: 'SERVICED' });
    await proof(f.stop.id, f.foreign.organizationId);
    const viewer = await identity(f.own.organizationId, 'VIEWER'); const firstToken = await session(viewer);
    const first = await request(app.getHttpServer()).get('/api/metrics/overview')
      .auth(firstToken, { type: 'bearer' }).expect(200);
    expect(first.body.serviceLevel.proofCaptureRate).toBe(0);
    expect(first.body.workload).toMatchObject({ totalStops: 1, servicedStops: 1 });
    await proof(f.stop.id, f.own.organizationId);
    const freshToken = await session(viewer); expect(freshToken).not.toBe(firstToken);
    const fresh = await request(app.getHttpServer()).get('/api/metrics/overview')
      .auth(freshToken, { type: 'bearer' }).expect(200);
    expect(fresh.body.serviceLevel.proofCaptureRate).toBe(100);
    const foreignToken = await session(await identity(f.foreign.organizationId));
    const other = await request(app.getHttpServer()).get('/api/metrics/overview')
      .auth(foreignToken, { type: 'bearer' }).expect(200);
    expect(other.body.workload.totalStops).toBe(0); expect(other.body.serviceLevel.proofCaptureRate).toBe(0);
    await request(app.getHttpServer()).get('/api/metrics/overview').expect(401);
    const driverToken = await session(await identity(f.own.organizationId, 'DRIVER'));
    await request(app.getHttpServer()).get('/api/metrics/overview').auth(driverToken, { type: 'bearer' }).expect(403);
  });

  it('proves HTTP denial, owned decision save, fresh-session reads and independent database persistence', async () => {
    const f = await fixture(); const principal = await identity(f.own.organizationId);
    const token = await session(principal); const foreignProof = await proof(f.stop.id, f.foreign.organizationId);
    await event(f.stop.id, f.foreign.organizationId);
    const foreignDecision = await proof(f.stop.id, f.foreign.organizationId, 'BOL_DECISION');
    await request(app.getHttpServer()).post(`/api/route-run-stops/${f.stop.id}/serviced`)
      .auth(token, { type: 'bearer' }).expect(400);
    const saved = await request(app.getHttpServer()).post(`/api/route-run-stops/${f.stop.id}/proof-decision`)
      .auth(token, { type: 'bearer' }).send({ type: 'BOL', required: false, reason: 'Owned HTTP decision' }).expect(201);
    expect(saved.body.proof.id).not.toBe(foreignDecision.id);
    const nextToken = await session(principal); expect(nextToken).not.toBe(token);
    const detail = await request(app.getHttpServer()).get(`/api/route-runs/${f.route.id}`)
      .auth(nextToken, { type: 'bearer' }).expect(200);
    expect(detail.body.proofArtifacts.map((p: any) => p.id)).toEqual([saved.body.proof.id]);
    expect(JSON.stringify(detail.body)).not.toContain('PRIVATE');
    expect(detail.body.stops[0].proofStatus.signatureCaptured).toBe(false);
    for (const resource of ['proofs', 'timeline']) {
      const response = await request(app.getHttpServer()).get(`/api/route-run-stops/${f.stop.id}/${resource}`)
        .auth(nextToken, { type: 'bearer' }).expect(200);
      expect(JSON.stringify(response.body)).not.toContain('PRIVATE');
    }
    await request(app.getHttpServer()).get(`/api/proof-artifacts/${foreignProof.id}/download`)
      .auth(nextToken, { type: 'bearer' }).expect(404);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Proof).findOneByOrFail({ id: foreignDecision.id })).toEqual(foreignDecision);
      expect(await fresh.getRepository(Proof).findOneByOrFail({ id: saved.body.proof.id }))
        .toMatchObject({ organizationId: f.own.organizationId, metadata: { reason: 'Owned HTTP decision' } });
    } finally { await fresh.destroy(); }
  });

  it('recovers from real HTTP disconnects, then denies reassigned or suspended drivers', async () => {
    const f = await fixture();
    const principal = await identity(f.own.organizationId, 'DRIVER');
    const driver = await db.getRepository(Driver).save({ organizationId: f.own.organizationId,
      firstName: 'Proof', lastName: 'Driver', email: principal.user.email, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01') });
    await db.getRepository(Route).update(f.route.id, { driverId: driver.id });
    const path = '/api/route-run-stops/' + f.stop.id;
    const key = randomUUID();
    const bytes = Buffer.from('%PDF-1.4\nreal local bytes\n%%EOF');
    const server = app.getHttpServer();
    const token = await session(principal);
    const send = (auth: string, drop = 'none') => request(server).post(path + '/proof-file')
      .auth(auth, { type: 'bearer' }).set('x-test-drop-proof', drop)
      .field('actionId', key).field('type', 'DOCUMENT').attach('file', bytes, 'one.pdf');
    const read = (auth: string) => request(server).get(path + '/proof-actions/' + key).auth(auth, { type: 'bearer' });
    const root = await mkdtemp(join(tmpdir(), 'proof-http-retry-'));
    const service = app.get(RouteRunsService) as any;
    const original = service.proofStorage;
    vi.stubEnv('STORAGE_MODE', 'local');
    vi.stubEnv('PROOF_STORAGE_DIR', root);
    service.proofStorage = new (compiled('modules/dispatch/services/proof-storage.service.js').ProofStorageService)();
    try {
      await expect(send(token, 'before')).rejects.toMatchObject({ code: 'ECONNRESET' });
      await read(token).expect(200, { status: 'missing', proofId: null });
      expect(await readdir(root)).toHaveLength(0);
      await expect(send(token, 'after')).rejects.toMatchObject({ code: 'ECONNRESET' });
      const saved = await db.getRepository(Proof).findOneByOrFail({ routeRunStopId: f.stop.id });
      const fresh = await session(principal);
      await read(fresh).expect(200, { status: 'completed', proofId: saved.id });
      const replay = await Promise.all([send(fresh).expect(201), send(fresh).expect(201)]);
      expect(replay.map(r => r.body.proof.id)).toEqual([saved.id, saved.id]);
      const dispatcher = await session(await identity(f.own.organizationId));
      const download = await request(server).get('/api/proof-artifacts/' + saved.id + '/download')
        .auth(dispatcher, { type: 'bearer' }).expect(200);
      expect(download.body).toEqual(bytes);
      await db.getRepository(Route).update(f.route.id, { driverId: null });
      await read(fresh).expect(404);
      await send(fresh).expect(404);
      await db.getRepository(Route).update(f.route.id, { driverId: driver.id });
      const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
      await db.getRepository(Access).save({ organizationId: f.own.organizationId, status: 'suspended' });
      await read(fresh).expect(401);
      await send(fresh).expect(401);
      expect(await readdir(join(root, f.own.organizationId, f.stop.id))).toHaveLength(1);
      expect(await db.getRepository(Proof).countBy({ routeRunStopId: f.stop.id })).toBe(1);
      expect(await db.getRepository(Event).countBy({ routeRunStopId: f.stop.id, eventType: 'PROOF_CAPTURED' })).toBe(1);
    } finally {
      service.proofStorage = original;
      vi.unstubAllEnvs();
    }
  });

  it('returns the original signature under concurrency, not a second proof or event', async () => {
    const f = await fixture();
    const principal = await identity(f.own.organizationId);
    const token = await session(principal);
    const path = '/api/route-run-stops/' + f.stop.id;
    const actionId = randomUUID();
    const metadata = { signerName: 'Synthetic', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.8 }]] };
    const post = (auth: string, fields = metadata, id: string | null = actionId) =>
      request(app.getHttpServer()).post(path + '/proof').auth(auth, { type: 'bearer' })
        .send({ actionId: id, type: 'SIGNATURE', uri: 'inline-signature', metadata: fields });
    const receipt = (auth: string) => request(app.getHttpServer()).get(path + '/proof-actions/' + actionId)
      .auth(auth, { type: 'bearer' });
    await post(token, metadata, null).expect(400);
    await post(token, metadata, '').expect(400);
    const [first, second] = await Promise.all([post(token).expect(201), post(token).expect(201)]);
    const proofId = first.body.proof.id;
    expect(second.body.proof.id).toBe(proofId);
    const next = await session(principal);
    await receipt(next).expect(200, { status: 'completed', proofId });
    await post(next, { ...metadata, signerName: 'Another' }).expect(409);
    const other = await session(await identity(f.own.organizationId));
    await receipt(other).expect(200, { status: 'missing', proofId: null });
    await post(other).expect(409);
    await receipt(await session(await identity(f.foreign.organizationId))).expect(404);
    expect(await db.getRepository(Proof).countBy({ routeRunStopId: f.stop.id })).toBe(1);
    expect(await db.getRepository(Event).countBy({ routeRunStopId: f.stop.id, eventType: 'PROOF_CAPTURED' })).toBe(1);
  });

  it('settles one object per action, rejects changed bytes and never re-PUTs ambiguous storage', async () => {
    const f = await fixture();
    const principal = await identity(f.own.organizationId);
    const token = await session(principal);
    const path = '/api/route-run-stops/' + f.stop.id;
    const body = '%PDF-1.4\nsynthetic proof\n%%EOF';
    const actionId = randomUUID();
    const service = app.get(RouteRunsService) as any;
    const Storage = compiled('modules/dispatch/services/proof-storage.service.js').ProofStorageService;
    vi.stubEnv('STORAGE_MODE', 'local');
    const storage = new Storage();
    const put = vi.fn(async (_file: unknown, planned: unknown) => planned);
    const previous = { proofStorage: service.proofStorage, platformService: service.platformService };
    const webhook = vi.fn();
    storage.saveProofFile = put;
    Object.assign(service, { proofStorage: storage, platformService: { dispatchWebhookEvent: webhook } });
    const send = (key: string, bytes = body, kind = 'DOCUMENT') =>
      request(app.getHttpServer()).post(path + '/proof-file').auth(token, { type: 'bearer' })
        .field('type', kind).field('actionId', key).attach('file', Buffer.from(bytes), 'test.pdf');
    try {
      await send(actionId, 'invalid').expect(400);
      const results = await Promise.all([send(actionId), send(actionId)]);
      expect(results.some(r => r.status === 201)).toBe(true);
      const proofId = results.find(r => r.status === 201)!.body.proof.id;
      for (const r of results) {
        if (r.status === 409) expect(r.body.message).toMatch(/not yet confirmed/);
        else expect([r.status, r.body.proof.id]).toEqual([201, proofId]);
      }
      const replay = await send(actionId).expect(201);
      expect(replay.body.proof.id).toBe(proofId);
      await send(actionId, body + 'changed').expect(409);
      await send(actionId, body, 'BOL').expect(409);
      expect(put).toHaveBeenCalledTimes(1);
      expect(webhook).toHaveBeenCalledTimes(1);
      const separate = await send(randomUUID()).expect(201);
      expect(separate.body.proof.id).not.toBe(proofId);
      const pending = randomUUID();
      put.mockRejectedValueOnce(new Error('Simulated lost storage acknowledgement'));
      await send(pending).expect(500);
      await send(pending).expect(409);
      await request(app.getHttpServer()).get(path + '/proof-actions/' + pending)
        .auth(token, { type: 'bearer' }).expect(200, { status: 'pending', proofId: null });
      expect(put).toHaveBeenCalledTimes(3);
      expect(webhook).toHaveBeenCalledTimes(2);
      expect(await db.getRepository(Proof).countBy({ routeRunStopId: f.stop.id })).toBe(2);
      expect(await db.getRepository(Event).countBy({ routeRunStopId: f.stop.id, eventType: 'PROOF_CAPTURED' })).toBe(2);
      expect(await db.query('SELECT status, count(*)::int AS n FROM trovan6_proof_ownership.proof_upload_intents WHERE route_run_stop_id=$1 GROUP BY status ORDER BY status', [f.stop.id]))
        .toEqual([{ status: 'completed', n: 2 }, { status: 'pending', n: 1 }]);
    } finally {
      Object.assign(service, previous);
      vi.unstubAllEnvs();
    }
  });

  it('serves owned proof bytes without a reusable browser cache entry', async () => {
    const f = await fixture();
    const principal = await identity(f.own.organizationId);
    const token = await session(principal);
    const stored = await db.getRepository(Proof).save({
      organizationId: f.own.organizationId, routeRunStopId: f.stop.id,
      type: 'DOCUMENT', uri: `local-proof://${f.own.organizationId}/${f.stop.id}/synthetic.pdf`,
      metadata: { originalName: 'synthetic.pdf', mimeType: 'application/pdf' },
    });
    const service = app.get(RouteRunsService) as any;
    const previousStorage = service.proofStorage;
    service.proofStorage = { readProofFile: vi.fn(async () => ({
      body: Buffer.from('synthetic proof bytes'), filename: 'synthetic.pdf',
      contentType: 'application/pdf', size: 21,
    })) };
    try {
      const response = await request(app.getHttpServer())
        .get(`/api/proof-artifacts/${stored.id}/download`)
        .auth(token, { type: 'bearer' })
        .expect('Cache-Control', 'no-store, private')
        .expect(200);
      expect(response.body).toEqual(Buffer.from('synthetic proof bytes'));
    } finally {
      service.proofStorage = previousStorage;
    }
  });

  it('preserves authenticated role/tenant and assigned-driver guards', async () => {
    const f = await fixture(); const path = `/api/route-run-stops/${f.stop.id}/proofs`;
    await request(app.getHttpServer()).get(path).expect(401);
    const foreignToken = await session(await identity(f.foreign.organizationId));
    await request(app.getHttpServer()).get(path).auth(foreignToken, { type: 'bearer' }).expect(404);
    const viewerToken = await session(await identity(f.own.organizationId, 'VIEWER'));
    await request(app.getHttpServer()).get(path).auth(viewerToken, { type: 'bearer' }).expect(200);
    await request(app.getHttpServer()).post(`/api/route-run-stops/${f.stop.id}/proof-decision`)
      .auth(viewerToken, { type: 'bearer' }).send({ type: 'BOL', required: false }).expect(403);
    const driver = await identity(f.own.organizationId, 'DRIVER');
    const driverRow = await db.getRepository(Driver).save({ organizationId: f.own.organizationId,
      firstName: 'Synthetic', lastName: 'Driver', email: driver.user.email, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01') });
    const driverToken = await session(driver);
    await request(app.getHttpServer()).get(path).auth(driverToken, { type: 'bearer' }).expect(404);
    await db.getRepository(Route).update(f.route.id, { driverId: driverRow.id });
    await proof(f.stop.id, f.foreign.organizationId);
    const assigned = await request(app.getHttpServer()).get(path).auth(driverToken, { type: 'bearer' }).expect(200);
    expect(assigned.body.proofs).toEqual([]);
    const manifest = await request(app.getHttpServer()).get('/api/driver/manifest')
      .auth(driverToken, { type: 'bearer' }).expect(200);
    expect(JSON.stringify(manifest.body)).not.toContain('PRIVATE');
    expect(JSON.stringify(manifest.body)).not.toContain('"signatureCaptured":true');
  });

  it('binds a VIEWER+DRIVER session to its assigned route for stop, proof and message writes', async () => {
    const f = await fixture();
    const principal = await identity(f.own.organizationId, ['VIEWER', 'DRIVER']);
    const ownDriver = await db.getRepository(Driver).save({ organizationId: f.own.organizationId,
      firstName: 'Mixed', lastName: 'Driver', email: principal.user.email, phone: '5550100200',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01') });
    const otherDriver = await db.getRepository(Driver).save({ organizationId: f.own.organizationId,
      firstName: 'Other', lastName: 'Driver', email: `${randomUUID()}@example.test`, phone: '5550100300',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01') });
    await db.getRepository(Route).update(f.route.id, { driverId: otherDriver.id });
    const ownRoute = await db.getRepository(Route).save({ organizationId: f.own.organizationId,
      driverId: ownDriver.id, jobIds: [], status: 'in_progress', workflowStatus: 'in_progress' });
    const ownStop = await db.getRepository(Stop).save({ organizationId: f.own.organizationId,
      routeId: ownRoute.id, jobId: randomUUID(), jobStopId: randomUUID(),
      stopSequence: 1, status: 'PENDING' });
    const token = await session(principal);
    const signature = { type: 'SIGNATURE', uri: 'inline-signature', metadata: {
      signerName: 'Synthetic recipient', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.8 }]],
    } };

    await request(app.getHttpServer()).post(`/api/route-run-stops/${f.stop.id}/mark-arrived`)
      .auth(token, { type: 'bearer' }).expect(404);
    await request(app.getHttpServer()).post(`/api/route-run-stops/${f.stop.id}/proof`)
      .auth(token, { type: 'bearer' }).send(signature).expect(404);
    await request(app.getHttpServer()).post(`/api/route-runs/${f.route.id}/messages`)
      .auth(token, { type: 'bearer' }).send({ body: 'Foreign route message' }).expect(404);

    await request(app.getHttpServer()).post(`/api/route-run-stops/${ownStop.id}/mark-arrived`)
      .auth(token, { type: 'bearer' }).expect(201);
    await request(app.getHttpServer()).post(`/api/route-run-stops/${ownStop.id}/proof`)
      .auth(token, { type: 'bearer' }).send(signature).expect(201);
    const sent = await request(app.getHttpServer()).post(`/api/route-runs/${ownRoute.id}/messages`)
      .auth(token, { type: 'bearer' }).send({ body: 'Assigned driver check-in' }).expect(201);
    expect(sent.body.message.senderRole).toBe('DRIVER');

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: f.stop.id })).status).toBe('ARRIVED');
      expect(await fresh.getRepository(Event).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await fresh.getRepository(Proof).countBy({ routeRunStopId: f.stop.id })).toBe(0);
      expect(await fresh.getRepository(Message).countBy({ routeId: f.route.id })).toBe(0);
      expect((await fresh.getRepository(Stop).findOneByOrFail({ id: ownStop.id })).status).toBe('ARRIVED');
      expect(await fresh.getRepository(Proof).countBy({ routeRunStopId: ownStop.id })).toBe(1);
      expect(await fresh.getRepository(Message).findOneByOrFail({ routeId: ownRoute.id }))
        .toMatchObject({ senderRole: 'DRIVER', body: 'Assigned driver check-in' });
    } finally { await fresh.destroy(); }
  });
});
