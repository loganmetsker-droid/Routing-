import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertP0Target } from './p0-target.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'backend/package.json'));
const { ValidationPipe } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');
const { JwtService } = require('@nestjs/jwt');
const { DataSource } = require('typeorm');
const request = require('supertest');
const compiled = (path) => require(resolve(root, 'backend/dist/backend/src', path));
const databaseUrl = process.env.TROVAN6_TEST_DATABASE_URL;
const ownerEmail = 'p0-owner@example.test';
const ownerPassword = 'p0-only-password';

describe('P0 real PostGIS/Redis REST lane', { timeout: 60000 }, () => {
  let app;
  let database;
  let jwt;

  function assertTestTarget() {
    assertP0Target(process.env);
  }

  async function boot() {
    const { AppModule } = compiled('app.module.js');
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    jwt = app.get(JwtService);
  }

  async function closeApp() {
    if (app) {
      await app.close();
      app = undefined;
    }
  }

  function useSolvedRouting(t) {
    const target = process.env.TROVAN6_TEST_SOLVED_ROUTING_URL;
    assert.match(target ?? '', /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
    assert.ok(Number(new URL(target).port) <= 65535);
    assert.notEqual(target, process.env.TROVAN6_TEST_ROUTING_SERVICE_URL);
    const { DispatchService } = compiled('modules/dispatch/dispatch.service.js');
    const dispatch = app.get(DispatchService);
    const previous = dispatch.routingServiceUrl;
    dispatch.routingServiceUrl = target;
    t.after(() => { dispatch.routingServiceUrl = previous; });
    return dispatch;
  }

  async function createSolvableVan(token, organizationId) {
    const { body } = await request(app.getHttpServer()).post('/api/vehicles')
      .set('Authorization', `Bearer ${token}`)
      .send({
        make: 'Synthetic', model: 'Pallet van', year: 2024, licensePlate: `P0-${randomUUID().slice(0, 8)}`,
        vehicleType: 'van', fuelType: 'diesel', capacityWeightKg: 1500, capacityVolumeM3: 12.5,
        routingProfile: { cargo: { interiorLengthIn: 120, interiorWidthIn: 80, interiorHeightIn: 78,
          doorHeightIn: 70, maxPalletPositions: 2, maxStackLevels: 1 } },
      }).expect(201);
    const id = body.vehicle.id;
    await database.query('UPDATE vehicles SET current_location = $1 WHERE id = $2 AND organization_id = $3',
      [JSON.stringify({ lat: 38.627, lng: -90.199 }), id, organizationId]);
    return id;
  }

  async function confirmDispatchInputs(token, job, delivery) {
    const { body } = await request(app.getHttpServer()).post(`/api/jobs/${job.id}/confirm-cargo`)
      .set('Authorization', `Bearer ${token}`)
      .send({ source: 'measured', expectedRevision: job.revision, load: {
        palletCount: 1, palletLengthIn: 40, palletWidthIn: 40, palletHeightIn: 24, palletWeightLb: 100, stackable: false,
      } }).expect(201);
    assert.equal(body.job.cargoVerified, true);
    const { body: confirmed } = await request(app.getHttpServer()).post(`/api/jobs/${job.id}/signature-policy`)
      .set('Authorization', `Bearer ${token}`)
      .send({ expectedRevision: body.job.revision, delivery }).expect(201);
    assert.equal(confirmed.job.signaturePolicy.delivery, delivery);
    assert.ok(confirmed.job.signaturePolicy.id);
    return confirmed.job.signaturePolicy;
  }

  async function assertPublishedSignature(routeId, jobId, policy) {
    const stops = await database.query(
      `SELECT s.proof_required, s.job_stop_id, r.route_data->'signatureInputs'->($2::text) AS input
         FROM route_run_stops s JOIN routes r ON r.id = s.route_id
        WHERE s.route_id = $1 AND s.job_id = $2::uuid`, [routeId, jobId]);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].proof_required, policy.delivery);
    assert.deepEqual(stops[0].input, { id: policy.id, delivery: stops[0].job_stop_id });
  }

  function assertSolved(solution, jobId) {
    assert.equal(solution.success, true);
    assert.deepEqual(solution.route.map(stop => stop.job_id), [jobId]);
    assert.equal(solution.num_jobs, 1);
    const provenance = solution.planner_diagnostics.provenance;
    assert.equal(provenance.matrix_mode, 'road_network');
    assert.equal(provenance.matrix_provider, 'p0-synthetic-table');
    assert.equal(provenance.fallback_used, false);
    assert.match(solution.cargoInputs[jobId], /^[a-f0-9]{64}$/);
  }

  before(async () => {
    assertTestTarget();
    assert.equal(process.env.DATABASE_URL, databaseUrl, 'Nest and test targets must match');
    for (const directory of [process.cwd(), resolve(process.cwd(), '..')]) {
      for (const file of ['.env', '.env.local']) assert.equal(existsSync(resolve(directory, file)), false, 'No env files permitted in test working directories');
    }
    database = new DataSource({ type: 'postgres', url: databaseUrl });
    await database.initialize();
    const tables = await database.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'spatial_ref_sys'");
    assert.equal(tables.length, 0, 'Migrations require an empty audit database');
    const migrationDb = compiled('data-source.js').AppDataSource;
    try {
      await migrationDb.initialize();
      const applied = await migrationDb.runMigrations({ transaction: 'all' });
      assert.equal(applied.length, migrationDb.migrations.length);
      assert.ok(applied.length > 0);
      assert.deepEqual(await migrationDb.runMigrations({ transaction: 'all' }), []);
      console.log(`Applied ${applied.length} migrations; second pass applied zero`);
    } finally { if (migrationDb.isInitialized) await migrationDb.destroy(); }
    await boot();
    assert.equal(app.get(DataSource).options.url, databaseUrl);
  });

  after(async () => {
    await closeApp();
    if (database?.isInitialized) await database.destroy();
  });

  it('migrates a persistent owner session/job and denies a fresh foreign tenant client', async () => {
    await request(app.getHttpServer()).get('/api/jobs').expect(401);
    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: ownerEmail, password: ownerPassword })
      .expect(201);
    let ownerToken = login.body.accessToken;
    assert.ok(ownerToken);

    const created = await request(app.getHttpServer())
      .post('/api/jobs')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        customerName: 'Synthetic P0 customer',
        deliveryAddress: '100 Test Avenue, Test City',
        deliveryLocation: { lat: 38.627, lng: -90.199 },
        timeWindowStart: '2030-01-01T10:00:00.000Z',
        timeWindowEnd: '2030-01-01T11:00:00.000Z',
      })
      .expect(201);
    const jobId = created.body.job.id;
    const { getQueueToken } = require('@nestjs/bull');
    const queued = await app.get(getQueueToken('jobs')).getJob(jobId);
    assert.equal(queued.data.jobId, jobId, 'Job must persist in real Redis');

    const persisted = await database.query('SELECT organization_id, customer_name FROM jobs WHERE id = $1', [jobId]);
    assert.deepEqual(persisted, [{ organization_id: login.body.user.organizationId, customer_name: 'Synthetic P0 customer' }]);

    // Recreate the Nest application and HTTP client; this is not a process restart.
    await closeApp();
    await boot();
    assert.equal((await app.get(getQueueToken('jobs')).getJob(jobId)).data.jobId, jobId);
    await request(app.getHttpServer())
      .get(`/api/jobs/${jobId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200)
      .expect((response) => assert.equal(response.body.job.id, jobId));

    const freshLogin = await request(app.getHttpServer()).post('/api/auth/login')
      .send({ email: ownerEmail, password: ownerPassword }).expect(201);
    assert.notEqual(freshLogin.body.sessionId, login.body.sessionId);
    await request(app.getHttpServer()).delete(`/api/auth/sessions/${login.body.sessionId}`)
      .set('Authorization', `Bearer ${freshLogin.body.accessToken}`).expect(200);
    await request(app.getHttpServer()).get(`/api/jobs/${jobId}`)
      .set('Authorization', `Bearer ${ownerToken}`).expect(401);
    ownerToken = freshLogin.body.accessToken;

    const foreign = { userId: randomUUID(), organizationId: randomUUID(), sessionId: randomUUID() };
    await database.query(
      `INSERT INTO organizations(id, name, slug, service_timezone, settings)
       VALUES ($1, 'Synthetic Foreign Tenant', $2, 'UTC', '{}'::jsonb)`,
      [foreign.organizationId, `p0-foreign-${foreign.organizationId.slice(0, 8)}`],
    );
    await database.query(
      `INSERT INTO app_users(id, email, display_name, auth_provider, is_active)
       VALUES ($1, $2, 'Synthetic Foreign User', 'local-config', true)`,
      [foreign.userId, `foreign-${foreign.userId}@example.test`],
    );
    await database.query(
      `INSERT INTO organization_memberships(id, organization_id, user_id, role, roles, is_default)
       VALUES ($1, $2, $3, 'DISPATCHER', '["DISPATCHER"]'::jsonb, true)`,
      [randomUUID(), foreign.organizationId, foreign.userId],
    );
    await database.query(
      `INSERT INTO auth_sessions(id, user_id, organization_id, email, auth_provider, roles, last_seen_at)
       VALUES ($1, $2, $3, $4, 'local-config', '["DISPATCHER"]'::jsonb, NOW())`,
      [foreign.sessionId, foreign.userId, foreign.organizationId, `foreign-${foreign.userId}@example.test`],
    );
    const foreignToken = await jwt.signAsync({
      sub: foreign.userId,
      sid: foreign.sessionId,
      email: `foreign-${foreign.userId}@example.test`,
      organizationId: foreign.organizationId,
      roles: ['DISPATCHER'],
    });

    await request(app.getHttpServer())
      .get('/api/jobs')
      .set('Authorization', `Bearer ${foreignToken}`)
      .expect(200)
      .expect((response) => assert.deepEqual(response.body.jobs, []));
    await request(app.getHttpServer())
      .get(`/api/jobs/${jobId}`)
      .set('Authorization', `Bearer ${foreignToken}`)
      .expect(404);
    await request(app.getHttpServer())
      .patch(`/api/jobs/${jobId}`)
      .set('Authorization', `Bearer ${foreignToken}`)
      .send({ customerName: 'Foreign overwrite attempt' })
      .expect(404);

    await request(app.getHttpServer())
      .get(`/api/jobs/${jobId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200)
      .expect((response) => assert.equal(response.body.job.customerName, 'Synthetic P0 customer'));
  });

  it('reconciles a confirmed job through Bull only after it belongs to a solved route', async (t) => {
    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: ownerEmail, password: ownerPassword })
      .expect(201);
    const organizationId = login.body.user.organizationId;
    useSolvedRouting(t);
    const vehicleId = await createSolvableVan(login.body.accessToken, organizationId);
    const created = await request(app.getHttpServer())
      .post('/api/jobs')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({
        customerName: 'Synthetic queued assignment',
        deliveryAddress: '300 Test Avenue, Test City',
        deliveryLocation: { lat: 38.635, lng: -90.201 },
      })
      .expect(201);
    const jobId = created.body.job.id;
    const { getQueueToken } = require('@nestjs/bull');
    const queue = app.get(getQueueToken('jobs'));
    const assign = async () => (await queue.add('assign-to-route', { jobId }, { attempts: 1 })).finished();
    assert.deepEqual(await assign(), { success: false, jobId, reason: 'cargo-confirmation-required' });
    const policy = await confirmDispatchInputs(login.body.accessToken, created.body.job, true);
    assert.deepEqual(await assign(), { success: false, jobId, reason: 'no-open-route-available' });
    assert.deepEqual(await database.query('SELECT assigned_route_id FROM jobs WHERE id = $1', [jobId]),
      [{ assigned_route_id: null }]);
    const published = await request(app.getHttpServer()).post('/api/dispatch/routes')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({ vehicleId, jobIds: [jobId] }).expect(201);
    const route = published.body.route;
    const [saved] = await database.query('SELECT route_data FROM routes WHERE id = $1 AND organization_id = $2',
      [route.id, organizationId]);
    assertSolved(saved.route_data, jobId);
    await assertPublishedSignature(route.id, jobId, policy);
    // Reproduce only the missing job-side link that the queue is allowed to repair.
    const repairedFixture = await database.query(
      'UPDATE jobs SET assigned_route_id = NULL, status = $1 WHERE id = $2 AND organization_id = $3 AND assigned_route_id = $4 RETURNING id',
      [created.body.job.status, jobId, organizationId, route.id]);
    assert.equal(repairedFixture[1], 1);
    const outcome = await assign();
    assert.equal(outcome.success, true);
    assert.equal(outcome.jobId, jobId);
    assert.equal(outcome.routeId, route.id);
    assert.ok(!Number.isNaN(Date.parse(outcome.assignedAt)));
    const persisted = await database.query(
      'SELECT assigned_route_id, status::text AS status FROM jobs WHERE id = $1', [jobId],
    );
    assert.deepEqual(persisted, [{ assigned_route_id: route.id, status: 'scheduled' }]);
    const routes = await database.query('SELECT job_ids, job_count FROM routes WHERE id = $1', [route.id]);
    assert.deepEqual(routes, [{ job_ids: [jobId], job_count: 1 }]);

    const malformed = await queue.add('assign-to-route', {}, { attempts: 1 });
    await assert.rejects(malformed.finished(), /Queued job ID is invalid/);
    assert.deepEqual(await database.query('SELECT job_ids, job_count FROM routes WHERE id = $1', [route.id]),
      [{ job_ids: [jobId], job_count: 1 }]);
  });

  it('does not expose database-backed legacy optimizer endpoints', async () => {
    const optimizerUrl = process.env.TROVAN6_TEST_ROUTING_SERVICE_URL;
    const token = process.env.ROUTING_SERVICE_INTERNAL_TOKEN;
    const organizationId = randomUUID();
    for (const path of ['/route', '/route/global']) {
      const response = await fetch(`${optimizerUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-routing-service-token': token,
          'x-trovan-organization-id': organizationId,
        },
        body: JSON.stringify({
          vehicle_id: randomUUID(), vehicle_ids: [randomUUID()], job_ids: [randomUUID()],
        }),
      });
      assert.equal(response.status, 404, `${path} must not query customer data`);
    }
  });
  it('rejects the real OR-Tools estimated-matrix result without route or job writes', async () => {
    const optimizerUrl = process.env.TROVAN6_TEST_ROUTING_SERVICE_URL;
    assert.equal(process.env.ROUTING_SERVICE_URL, optimizerUrl);
    const health = await fetch(`${optimizerUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).matrixMode, 'estimated');
    const anonymous = await fetch(`${optimizerUrl}/optimize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan_date: new Date().toISOString(), vehicles: [], stops: [] }),
    });
    assert.equal(anonymous.status, 401, 'Optimizer must reject anonymous calls');

    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: ownerEmail, password: ownerPassword })
      .expect(201);
    const token = login.body.accessToken;
    const organizationId = login.body.user.organizationId;
    const vehicleResponse = await request(app.getHttpServer())
      .post('/api/vehicles')
      .set('Authorization', `Bearer ${token}`)
      .send({
        make: 'Synthetic', model: 'Optimizer Van', year: 2024,
        licensePlate: `P0-${randomUUID().slice(0, 8)}`,
        vehicleType: 'van', fuelType: 'diesel',
      })
      .expect(201);
    const vehicleId = vehicleResponse.body.vehicle.id;
    await database.query(
      'UPDATE vehicles SET current_location = $1 WHERE id = $2 AND organization_id = $3',
      [JSON.stringify({ lat: 38.627, lng: -90.199 }), vehicleId, organizationId],
    );
    const jobResponse = await request(app.getHttpServer())
      .post('/api/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Synthetic optimized customer',
        deliveryAddress: '500 Test Avenue, Test City',
        deliveryLocation: { lat: 38.635, lng: -90.201 },
      })
      .expect(201);
    const jobId = jobResponse.body.job.id;
    const rejected = await request(app.getHttpServer())
      .post('/api/dispatch/routes')
      .set('Authorization', `Bearer ${token}`)
      .send({ vehicleId, jobIds: [jobId] })
      .expect(400);
    assert.match(JSON.stringify(rejected.body), /ROUTE_QUALITY_NOT_DISPATCHABLE/);
    assert.deepEqual(await database.query(
      'SELECT id FROM routes WHERE organization_id = $1 AND job_ids @> $2::jsonb',
      [organizationId, JSON.stringify([jobId])],
    ), []);
    const [job] = await database.query(
      'SELECT assigned_route_id, status::text AS status FROM jobs WHERE id = $1', [jobId],
    );
    assert.equal(job.assigned_route_id, null);
    assert.notEqual(job.status, 'assigned');
  });

  it('rejects optimizer-unavailable fallback without route or job writes', async () => {
    await closeApp();
    process.env.ROUTING_SERVICE_URL = 'http://127.0.0.1:1';
    await boot();
    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: ownerEmail, password: ownerPassword })
      .expect(201);
    const token = login.body.accessToken;
    const organizationId = login.body.user.organizationId;
    const vehicleResponse = await request(app.getHttpServer())
      .post('/api/vehicles')
      .set('Authorization', `Bearer ${token}`)
      .send({
        make: 'Synthetic', model: 'P0 Van', year: 2024,
        licensePlate: `P0-${randomUUID().slice(0, 8)}`,
        vehicleType: 'van', fuelType: 'diesel',
      })
      .expect(201);
    const vehicleId = vehicleResponse.body.vehicle.id;
    await database.query(
      'UPDATE vehicles SET current_location = $1 WHERE id = $2 AND organization_id = $3',
      [JSON.stringify({ lat: 38.627, lng: -90.199 }), vehicleId, organizationId],
    );
    const jobResponse = await request(app.getHttpServer())
      .post('/api/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Synthetic route customer',
        deliveryAddress: '400 Test Avenue, Test City',
        deliveryLocation: { lat: 38.635, lng: -90.201 },
        timeWindowStart: '2030-01-03T10:00:00.000Z',
        timeWindowEnd: '2030-01-03T11:00:00.000Z',
      })
      .expect(201);
    const jobId = jobResponse.body.job.id;
    const rejected = await request(app.getHttpServer())
      .post('/api/dispatch/routes')
      .set('Authorization', `Bearer ${token}`)
      .send({ vehicleId, jobIds: [jobId] })
      .expect(400);
    assert.match(JSON.stringify(rejected.body), /ROUTE_QUALITY_NOT_DISPATCHABLE/);
    assert.deepEqual(await database.query(
      'SELECT id FROM routes WHERE organization_id = $1 AND job_ids @> $2::jsonb',
      [organizationId, JSON.stringify([jobId])],
    ), []);
    const [job] = await database.query(
      'SELECT assigned_route_id, status::text AS status FROM jobs WHERE id = $1', [jobId],
    );
    assert.equal(job.assigned_route_id, null);
    assert.notEqual(job.status, 'assigned');
  });

  it('claims an optimized job only once across concurrent route requests', async (t) => {
    const login = await request(app.getHttpServer()).post('/api/auth/login')
      .send({ email: ownerEmail, password: ownerPassword }).expect(201);
    const token = login.body.accessToken;
    const organizationId = login.body.user.organizationId;
    const vehicleId = await createSolvableVan(token, organizationId);
    const jobResponse = await request(app.getHttpServer()).post('/api/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({ customerName: 'Synthetic concurrency customer',
        deliveryAddress: '600 Test Avenue, Test City',
        deliveryLocation: { lat: 38.635, lng: -90.201 } })
      .expect(201);
    const jobId = jobResponse.body.job.id;

    const policy = await confirmDispatchInputs(token, jobResponse.body.job, false);
    const dispatch = useSolvedRouting(t);
    const originalCall = dispatch.callRoutingService;
    let arrivals = 0;
    let releaseBoth;
    const bothOptimized = new Promise((resolve) => { releaseBoth = resolve; });
    let timedOut = false;
    const barrierTimeout = setTimeout(() => { timedOut = true; releaseBoth(); }, 45000);
    // The real optimizer admits one solve per fleet. Serialize only solves, never the DB claims.
    let solving = Promise.resolve();
    dispatch.callRoutingService = async (...args) => {
      const next = solving.then(() => originalCall.apply(dispatch, args));
      solving = next.catch(() => {});
      const solution = await next;
      assertSolved(solution, jobId);
      arrivals += 1;
      if (arrivals === 2) releaseBoth();
      await bothOptimized;
      return solution;
    };
    try {
      const [first, second] = await Promise.all([1, 2].map(() => request(app.getHttpServer())
        .post('/api/dispatch/routes')
        .set('Authorization', `Bearer ${token}`)
        .send({ vehicleId, jobIds: [jobId] })));
      assert.equal(arrivals, 2, 'Both requests must reach optimization before the write race');
      assert.equal(timedOut, false, 'Neither request may start writing before both solves finish');
      assert.deepEqual([first.status, second.status].sort(), [201, 400]);
      const [rejected] = [first, second].filter((response) => response.status === 400);
      assert.match(JSON.stringify(rejected.body), /JOBS_INVALID_STATUS|JOBS_ALREADY_ASSIGNED/);
      const routes = await database.query(
        'SELECT id FROM routes WHERE organization_id = $1 AND job_ids @> $2::jsonb',
        [organizationId, JSON.stringify([jobId])],
      );
      assert.equal(routes.length, 1);
      const winner = [first, second].find(response => response.status === 201);
      assert.equal(winner.body.route.id, routes[0].id);
      await assertPublishedSignature(routes[0].id, jobId, policy);
      assert.deepEqual(await database.query(
        'SELECT route_id, status FROM route_versions WHERE route_id = $1', [routes[0].id],
      ), [{ route_id: routes[0].id, status: 'PUBLISHED' }]);
      assert.deepEqual(await database.query(
        'SELECT assigned_route_id, status::text AS status FROM jobs WHERE id = $1', [jobId],
      ), [{ assigned_route_id: routes[0].id, status: 'assigned' }]);
      const events = await database.query(
        "SELECT id FROM dispatch_events WHERE route_id = $1 AND code = 'ROUTE_CREATED'", [routes[0].id],
      );
      assert.equal(events.length, 1);
    } finally {
      clearTimeout(barrierTimeout);
      dispatch.callRoutingService = originalCall;
      releaseBoth();
    }
  });
});
