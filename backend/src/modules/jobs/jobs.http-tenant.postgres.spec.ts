import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Authenticated Job HTTP isolation with PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const secret = 'synthetic-http-regression-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  let db: DataSource;
  let app: INestApplication;
  let Session: any; let User: any; let Membership: any; let Job: any; let Customer: any; let Route: any; let Organization: any;
  let entities: any[];
  const schema = 'trovan6_jobs_http';

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    const Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    entities = [Job, Customer, Route, Vehicle, Session, User, Membership, Organization, Access,
      compiled('modules/jobs/entities/fleet-cargo-profile.entity.js').FleetCargoProfile,
      compiled('common/audit/audit-log.entity.js').AuditLog];
    db = new DataSource({ type: 'postgres', url, schema, entities });
    await db.initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_jobs_http');
    await db.synchronize();

    const JobsService = compiled('modules/jobs/jobs.service.js').JobsService;
    const JobsController = compiled('modules/jobs/jobs.controller.js').JobsController;
    const CustomersService = compiled('modules/customers/customers.service.js').CustomersService;
    const CustomersController = compiled('modules/customers/customers.controller.js').CustomersController;
    const AccessCodes = compiled('common/security/access-code-crypto.service.js').AccessCodeCryptoService;
    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const RolesGuard = compiled('common/guards/roles.guard.js').RolesGuard;
    const config = { get: (key: string, fallback?: unknown) => key === 'JWT_SECRET' ? secret : fallback };
    const module = await Test.createTestingModule({
      controllers: [JobsController, CustomersController],
      providers: [
        { provide: JobsService, useValue: new JobsService(db.getRepository(Job), db.getRepository(Customer)) },
        { provide: CustomersService, useValue: new CustomersService(db.getRepository(Customer)) },
        { provide: AccessCodes, useValue: new AccessCodes(config) },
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

  async function identity(roles = ['DISPATCHER'], organizationId = randomUUID()) {
    if (!await db.getRepository(Organization).findOneBy({ id: organizationId })) {
      await db.getRepository(Organization).save({ id: organizationId,
        name: 'Synthetic HTTP organization', slug: randomUUID() });
    }
    const user = await db.getRepository(User).save({
      email: `${randomUUID()}@example.test`, displayName: 'Synthetic operator', isActive: true,
    });
    const membership = await db.getRepository(Membership).save({
      userId: user.id, organizationId, role: roles[0], roles,
    });
    return { user, membership, organizationId };
  }

  async function session(principal: Awaited<ReturnType<typeof identity>>, claims: Record<string, unknown> = {}) {
    const record = await db.getRepository(Session).save({
      userId: principal.user.id, email: principal.user.email,
      organizationId: principal.organizationId, roles: principal.membership.roles,
    });
    const token = signer.sign({
      sub: principal.user.id, email: principal.user.email, organizationId: principal.organizationId,
      sid: record.id, roles: principal.membership.roles, ...claims,
    }, { expiresIn: '1h' });
    return { record, token };
  }

  async function createJob(token: string) {
    const response = await request(app.getHttpServer()).post('/api/jobs')
      .auth(token, { type: 'bearer' }).send({
        customerName: 'Synthetic HTTP job', pickupAddress: '100 Test Street',
        deliveryAddress: '200 Test Street', timeWindowStart: '2026-09-21T14:00:00Z',
        timeWindowEnd: '2026-09-21T15:00:00Z',
      }).expect(201);
    return response.body.job;
  }

  it('persists a UI-shaped write and reads it with a new signed session and DB connection', async () => {
    const operator = await identity();
    const first = await session(operator);
    const job = await createJob(first.token);
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`)
      .auth(first.token, { type: 'bearer' }).send({ notes: 'fresh-session readback' }).expect(200);
    const second = await session(operator);
    expect(second.record.id).not.toBe(first.record.id);
    const readback = await request(app.getHttpServer()).get(`/api/jobs/${job.id}`)
      .auth(second.token, { type: 'bearer' }).expect(200);
    expect(readback.body.job.notes).toBe('fresh-session readback');
    const fresh = new DataSource({ type: 'postgres', url, schema, entities });
    await fresh.initialize();
    try {
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: job.id }))
        .toMatchObject({ notes: 'fresh-session readback', organizationId: operator.organizationId });
    } finally { await fresh.destroy(); }
  });

  it('only applies an explicitly approved fleet profile in its own company and records the actual dispatcher', async () => {
    const owner = await identity(['OWNER']); const dispatcher = await identity(['DISPATCHER'],owner.organizationId);
    const outsider = await identity(['OWNER']); const viewer = await identity(['VIEWER'],owner.organizationId);
    const token = (await session(dispatcher)).token, other = (await session(outsider)).token;
    const post = (url:string, bearer:string) => request(app.getHttpServer()).post(url).auth(bearer,{type:'bearer'});
    const load = { palletCount:2,palletLengthIn:40,palletWidthIn:32,palletHeightIn:18,palletWeightLb:370,stackable:false };
    const profiles = '/api/jobs/cargo-profiles';
    const payload = {name:'Synthetic reviewed pallets',load};
    await post(profiles,token).send(payload).expect(403);
    const foreign = (await post(profiles,other).send(payload).expect(201)).body.profile;
    const job = await createJob(token), url = '/api/jobs/'+job.id+'/confirm-cargo';
    expect(job.cargoVerified).toBe(false);
    const decision = {source:'fleet_profile',profileId:foreign.id,expectedRevision:job.revision};
    await post(url,token).send(decision).expect(404);
    await post(url,(await session(viewer)).token).send(decision).expect(403);
    await post(url,other).send(decision).expect(404);
    expect((await request(app.getHttpServer()).get(profiles).auth(token,{type:'bearer'}).expect(200)).body.profiles).toEqual([]);
    const local = (await post(profiles,(await session(owner)).token).send(payload).expect(201)).body.profile;
    await post(url,token).send({...decision, profileId:local.id,actorId:owner.user.id}).expect(400);
    await post(url,token).send({source:'measured',load:{...load,stackable:null},expectedRevision:job.revision}).expect(400);
    await request(app.getHttpServer()).patch('/api/jobs/'+job.id).auth(token,{type:'bearer'}).send({status:'assigned'}).expect(409);
    const verified = await post(url,token).send({...decision,profileId:local.id}).expect(201);
    expect(verified.body.job).toMatchObject({id:job.id,cargoVerified:true});
    await post(url,token).send({...decision,profileId:local.id}).expect(409);
    const current = await request(app.getHttpServer()).get('/api/jobs/'+job.id).auth((await session(dispatcher)).token,{type:'bearer'}).expect(200);
    expect(current.body.job).toMatchObject({cargoVerified:true,status:'pending'});
    expect(current.body.job).not.toHaveProperty('cargoConfirmation');
    const rows = await db.query('SELECT actor_id, organization_id FROM trovan6_jobs_http.audit_logs WHERE action=$1 AND entity_id=$2',['cargo.confirmed',job.id]);
    expect(rows).toEqual([{actor_id:dispatcher.user.id, organization_id:owner.organizationId}]);
  });

  it('requires a revision for routing-critical edits but not a status-only lifecycle action', async () => {
    const operator = await identity(); const active = await session(operator); const job = await createJob(active.token);
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
      .send({ weight: 50 }).expect(400);
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
      .send({ status: 'cancelled' }).expect(200);
    expect(await db.getRepository(Job).findOneByOrFail({ id: job.id })).toMatchObject({ status: 'cancelled', weight: null });
  });

  it('attests an existing mixed manifest by revision, never by replacing or flattening its groups', async () => {
    const operator = await identity(); const {token} = await session(operator); const job = await createJob(token);
    const groups = [{quantity:1,lengthIn:40,widthIn:36,heightIn:24,weightLb:800,stackable:false},
      {quantity:2,lengthIn:20,widthIn:30,heightIn:25,weightLb:120,stackable:false,fragile:true}];
    await db.getRepository(Job).update(job.id,{routingRequirements:{load:{palletGroups:groups}}});
    const row = await db.getRepository(Job).findOneByOrFail({id:job.id});
    const post = (body:object) => request(app.getHttpServer()).post('/api/jobs/'+job.id+'/confirm-cargo').auth(token,{type:'bearer'}).send(body);
    await post({source:'manifest',expectedRevision:row.revision,load:groups}).expect(400);
    await post({source:'manifest',expectedRevision:row.revision}).expect(201);
    const read = await request(app.getHttpServer()).get('/api/jobs/'+job.id).auth((await session(operator)).token,{type:'bearer'}).expect(200);
    expect(read.body.job.cargoVerified).toBe(true);
    expect(read.body.job.routingRequirements.load).toMatchObject({palletGroups:groups,palletCount:3,totalWeightKg:471.74});
    expect(read.body.job.routingRequirements.load.palletWeightLb).toBeUndefined();
  });

  it('rejects generic routed-job completion and route transfer with fresh-session readback', async () => {
    const operator = await identity();
    const first = await session(operator);
    const job = await createJob(first.token);
    const route = await db.getRepository(Route).save({
      organizationId: operator.organizationId, jobIds: [job.id],
    });
    const otherRoute = await db.getRepository(Route).save({
      organizationId: operator.organizationId, jobIds: [],
    });
    await db.getRepository(Job).update(job.id, {
      status: 'in_progress', assignedRouteId: route.id,
    });

    for (const body of [
      { status: 'completed' },
      { completedAt: '2026-09-21T16:00:00.000Z' },
      { assignedRouteId: otherRoute.id },
    ]) {
      await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`)
        .auth(first.token, { type: 'bearer' }).send(body).expect(409);
    }
    const second = await session(operator);
    const readback = await request(app.getHttpServer()).get(`/api/jobs/${job.id}`)
      .auth(second.token, { type: 'bearer' }).expect(200);
    expect(readback.body.job).toMatchObject({
      status: 'in_progress', assignedRouteId: route.id, completedAt: null,
    });
    const fresh = new DataSource({ type: 'postgres', url, schema, entities });
    await fresh.initialize();
    try {
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: job.id }))
        .toMatchObject({ status: 'in_progress', assignedRouteId: route.id, completedAt: null });
    } finally { await fresh.destroy(); }
  });

  it.each([
    ['assigned status', { status: 'assigned' }],
    ['assigned route', { assignedRouteId: 'route' }],
    ['started status', { status: 'in_progress' }],
  ])('rejects routing-critical edits for %s without changing the job', async (_label, state) => {
    const operator = await identity(); const active = await session(operator); const job = await createJob(active.token);
    const route = await db.getRepository(Route).save({ organizationId: operator.organizationId, jobIds: [job.id] });
    await db.getRepository(Job).update(job.id, {
      status: state.status || 'pending', assignedRouteId: state.assignedRouteId ? route.id : null,
    });
    const current = await db.getRepository(Job).findOneByOrFail({ id: job.id });
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
      .send({ weight: 50, expectedRevision: current.revision }).expect(409);
    expect(await db.getRepository(Job).findOneByOrFail({ id: job.id })).toMatchObject({
      weight: null, status: current.status, assignedRouteId: current.assignedRouteId,
    });
  });

  it('returns a conflict for a stale routing draft and preserves the newer stored value', async () => {
    const operator = await identity(); const active = await session(operator); const job = await createJob(active.token);
    const staleRevision = job.revision;
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
      .send({ notes: 'newer operator note' }).expect(200);
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
      .send({ weight: 50, expectedRevision: staleRevision }).expect(409);
    expect(await db.getRepository(Job).findOneByOrFail({ id: job.id })).toMatchObject({
      notes: 'newer operator note', weight: null,
    });
  });

  it('allows exactly one of two concurrent routing edits for the same revision', async () => {
    const operator = await identity(); const active = await session(operator); const job = await createJob(active.token);
    const attempts = await Promise.all([
      request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
        .send({ weight: 50, expectedRevision: job.revision }),
      request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
        .send({ weight: 75, expectedRevision: job.revision }),
    ]);
    expect(attempts.map(item => item.status).sort()).toEqual([200, 409]);
    expect([50, 75]).toContain(Number((await db.getRepository(Job).findOneByOrFail({ id: job.id })).weight));
  });

  it('persists a valid routing edit through a new session and independent connection', async () => {
    const operator = await identity(); const first = await session(operator); const job = await createJob(first.token);
    const saved = await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(first.token, { type: 'bearer' })
      .send({ weight: 50, expectedRevision: job.revision }).expect(200);
    expect(Number(saved.body.job.weight)).toBe(50);
    const second = await session(operator); expect(second.record.id).not.toBe(first.record.id);
    const readback = await request(app.getHttpServer()).get(`/api/jobs/${job.id}`)
      .auth(second.token, { type: 'bearer' }).expect(200);
    expect(Number(readback.body.job.weight)).toBe(50);
    const fresh = new DataSource({ type: 'postgres', url, schema, entities }); await fresh.initialize();
    try { expect(Number((await fresh.getRepository(Job).findOneByOrFail({ id: job.id })).weight)).toBe(50); }
    finally { await fresh.destroy(); }
  });

  it('rejects cross-tenant reads, writes and customer references without partial writes', async () => {
    const a = await identity(); const b = await identity();
    const sessionA = await session(a); const sessionB = await session(b);
    const job = await createJob(sessionA.token);
    const foreignCustomer = await db.getRepository(Customer).save({ name: 'Foreign customer', organizationId: b.organizationId });
    await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).auth(sessionB.token, { type: 'bearer' }).expect(404);
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(sessionB.token, { type: 'bearer' })
      .send({ notes: 'foreign overwrite' }).expect(404);
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(sessionA.token, { type: 'bearer' })
      .send({ customerId: foreignCustomer.id, notes: 'partial overwrite' }).expect(400);
    const result = await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).auth(sessionA.token, { type: 'bearer' }).expect(200);
    expect(result.body.job.notes).toBeNull();
    expect(result.body.job.customerId).toBeNull();
  });

  it('enforces current roles instead of old ADMIN token claims', async () => {
    const operator = await identity(['ADMIN']);
    const active = await session(operator);
    const job = await createJob(active.token);
    await db.getRepository(Membership).update({ id: operator.membership.id }, { role: 'VIEWER', roles: ['VIEWER'] });
    await request(app.getHttpServer()).patch(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' })
      .send({ notes: 'unauthorized update' }).expect(403);
    await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' }).expect(200);
    expect((await db.getRepository(Job).findOneByOrFail({ id: job.id })).notes).toBeNull();
  });

  it('rejects revoked, suspended, tenant-mismatched and unsigned requests', async () => {
    const operator = await identity();
    const active = await session(operator);
    const job = await createJob(active.token);
    await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).expect(401);
    const mismatched = await session(operator, { organizationId: randomUUID() });
    await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).auth(mismatched.token, { type: 'bearer' }).expect(401);
    await db.getRepository(Session).update({ id: active.record.id }, { revokedAt: new Date() });
    await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).auth(active.token, { type: 'bearer' }).expect(401);
    const fresh = await session(operator);
    await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).auth(fresh.token, { type: 'bearer' }).expect(200);
    await db.getRepository(User).update({ id: operator.user.id }, { isActive: false });
    await request(app.getHttpServer()).get(`/api/jobs/${job.id}`).auth(fresh.token, { type: 'bearer' }).expect(401);
  });
});
