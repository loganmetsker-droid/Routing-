import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver } from '@nestjs/apollo';
import { ThrottlerModule } from '@nestjs/throttler';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('GraphQL Job authority with real PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const signer = new JwtService({ secret: 'synthetic-graphql-test-secret-not-for-deployment' });
  const schema = 'trovan6_jobs_graphql';
  let db: DataSource; let app: INestApplication;
  let Job: any; let Customer: any; let Session: any; let User: any; let Membership: any; let Organization: any;
  let entities: any[];
  let jobsService: any;

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    compiled('modules/jobs/enums-registration.js');
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    const Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    const Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    entities = [Job, Customer, Route, Vehicle, Session, User, Membership, Organization, Access];
    db = new DataSource({ type: 'postgres', url, schema, entities });
    await db.initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_jobs_graphql');
    await db.synchronize();

    const JobsService = compiled('modules/jobs/jobs.service.js').JobsService;
    const JobsResolver = compiled('modules/jobs/jobs.resolver.js').JobsResolver;
    const JobsController = compiled('modules/jobs/jobs.controller.js').JobsController;
    const AccessCodes = compiled('common/security/access-code-crypto.service.js').AccessCodeCryptoService;
    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const RolesGuard = compiled('common/guards/roles.guard.js').RolesGuard;
    const RequestThrottlerGuard = compiled('common/guards/request-throttler.guard.js').RequestThrottlerGuard;
    const graphqlConfig = compiled('config/graphql.config.js').graphqlConfig;
    const config = { get: (key: string, fallback?: unknown) => ({
      JWT_SECRET: 'synthetic-graphql-test-secret-not-for-deployment', NODE_ENV: 'production',
    } as Record<string, unknown>)[key] ?? fallback };
    jobsService = new JobsService(db.getRepository(Job), db.getRepository(Customer));
    const module = await Test.createTestingModule({
      controllers: [JobsController],
      imports: [
        GraphQLModule.forRoot({ driver: ApolloDriver, ...graphqlConfig(config) }),
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
      ],
      providers: [
        JobsResolver,
        { provide: JobsService, useValue: jobsService },
        { provide: AccessCodes, useValue: new AccessCodes(config) },
        { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new RolesGuard(reflector), inject: [Reflector] },
        { provide: APP_GUARD, useClass: RequestThrottlerGuard },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  async function identity(roles = ['DISPATCHER']) {
    const organizationId = randomUUID();
    await db.getRepository(Organization).save({ id: organizationId,
      name: 'Synthetic GraphQL organization', slug: randomUUID() });
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`, displayName: 'Synthetic GraphQL operator', isActive: true });
    const membership = await db.getRepository(Membership).save({ userId: user.id, organizationId, role: roles[0], roles });
    return { user, membership, organizationId };
  }
  async function session(actor: Awaited<ReturnType<typeof identity>>) {
    const record = await db.getRepository(Session).save({ userId: actor.user.id, email: actor.user.email, organizationId: actor.organizationId, roles: actor.membership.roles });
    return { record, token: signer.sign({ sub: actor.user.id, email: actor.user.email, organizationId: actor.organizationId, sid: record.id, roles: actor.membership.roles }, { expiresIn: '1h' }) };
  }
  function query(token: string | undefined, document: string, variables = {}) {
    const req = request(app.getHttpServer()).post('/graphql');
    if (token) req.auth(token, { type: 'bearer' });
    return req.send({ query: document, variables });
  }
  const input = { customerName: 'Synthetic GraphQL customer', pickupAddress: '100 Test Street', deliveryAddress: '200 Test Street', timeWindowStart: '2026-09-21T14:00:00Z', timeWindowEnd: '2026-09-21T15:00:00Z' };
  async function seed(actor: Awaited<ReturnType<typeof identity>>) {
    return db.getRepository(Job).save({ ...input, organizationId: actor.organizationId, routingRequirements: { site: { accessCode: 'synthetic-private-code', accessCodeEncrypted: { ciphertext: 'synthetic-envelope' } } } });
  }

  it('executes an authorized query with masked requirements and unchanged stored secrets', async () => {
    const actor = await identity(); const active = await session(actor); const job = await seed(actor);
    const response = await query(active.token, 'query($id: ID!) { job(id: $id) { id routingRequirements } }', { id: job.id });
    expect(response.status).toBe(200);
    expect(response.body.errors).toBeUndefined();
    expect(response.body.data.job).toMatchObject({ id: job.id, routingRequirements: { site: { accessCodeConfigured: true } } });
    expect(response.text).not.toContain('synthetic-private-code');
    expect(response.text).not.toContain('synthetic-envelope');
    expect((await db.getRepository(Job).findOneByOrFail({ id: job.id })).routingRequirements.site.accessCode).toBe('synthetic-private-code');
    expect(response.headers['x-ratelimit-limit']).toBe('120');
  });

  it('persists an authorized mutation and reads it with a new session and database connection', async () => {
    const actor = await identity(); const first = await session(actor);
    const created = await query(first.token, 'mutation($input: CreateJobDto!) { createJob(input: $input) { id customerName } }', { input });
    expect(created.body.errors).toBeUndefined();
    const job = created.body.data.createJob;
    const fresh = await session(actor);
    expect(fresh.record.id).not.toBe(first.record.id);
    const read = await query(fresh.token, 'query($id: ID!) { job(id: $id) { id customerName } }', { id: job.id });
    expect(read.body.errors).toBeUndefined();
    expect(read.body.data.job).toEqual(job);
    const connection = new DataSource({ type: 'postgres', url, schema, entities });
    await connection.initialize();
    try {
      expect(await connection.getRepository(Job).findOneByOrFail({ id: job.id })).toMatchObject({ organizationId: actor.organizationId, customerName: input.customerName });
    } finally { await connection.destroy(); }
  });

  it('denies foreign detail/mutation and keeps tenant list isolation', async () => {
    const a = await identity(); const b = await identity(); const token = (await session(b)).token;
    const own = await seed(b); const foreign = await seed(a);
    const list = await query(token, '{ jobs { id routingRequirements } }');
    expect(list.body.errors).toBeUndefined();
    expect(list.body.data.jobs.map((job: any) => job.id)).toContain(own.id);
    expect(list.body.data.jobs.map((job: any) => job.id)).not.toContain(foreign.id);
    const lookup = vi.spyOn(jobsService, 'findOne');
    try {
      for (const document of ['query($id: ID!) { job(id: $id) { id } }', 'mutation($id: ID!) { updateJob(id: $id, input: { notes: "foreign overwrite" }) { id } }']) {
        const denied = await query(token, document, { id: foreign.id });
        expect(denied.body.data).toBeNull();
        // Apollo maps 404 to INTERNAL_SERVER_ERROR; production formatting redacts it.
        expect(denied.body.errors[0]).toMatchObject({ message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } });
        // Prove a real tenant-scoped 404, not an unrelated runtime crash.
        await expect(lookup.mock.results.at(-1)?.value).rejects.toMatchObject({ status: 404 });
      }
    } finally { lookup.mockRestore(); }
    expect((await db.getRepository(Job).findOneByOrFail({ id: foreign.id })).notes).toBeNull();
  });

  it('honors role downgrade and revocation despite old token claims', async () => {
    const actor = await identity(['ADMIN']); const active = await session(actor); const job = await seed(actor);
    await db.getRepository(Membership).update({ id: actor.membership.id }, { role: 'VIEWER', roles: ['VIEWER'] });
    const denied = await query(active.token, 'mutation($id: ID!) { updateJob(id: $id, input: { notes: "stale admin" }) { id } }', { id: job.id });
    expect(denied.body.data).toBeNull();
    expect(denied.body.errors[0].extensions.code).toBe('FORBIDDEN');
    expect((await db.getRepository(Job).findOneByOrFail({ id: job.id })).notes).toBeNull();
    const read = await query(active.token, '{ jobs { id } }');
    expect(read.body.errors).toBeUndefined();
    await db.getRepository(Session).update({ id: active.record.id }, { revokedAt: new Date() });
    for (const token of [active.token, undefined]) {
      const result = await query(token, '{ jobs { id } }');
      expect(result.body.data).toBeNull();
      expect(result.body.errors[0].extensions.code).toBe('UNAUTHENTICATED');
    }
  });

  it('keeps authenticated REST requests working through the same global adapter', async () => {
    const actor = await identity(); const active = await session(actor); const job = await seed(actor);
    const response = await request(app.getHttpServer()).get(`/jobs/${job.id}`).auth(active.token, { type: 'bearer' }).expect(200);
    expect(response.body.job.id).toBe(job.id);
    expect(response.headers['x-ratelimit-limit']).toBe('120');
    expect(response.text).not.toContain('synthetic-private-code');
  });

  it('enforces the existing 120-request GraphQL limit instead of bypassing throttling', async () => {
    const actor = await identity(); const active = await session(actor);
    for (let i = 0; i < 120; i++) {
      const allowed = await query(active.token, '{ pendingJobs { id } }');
      expect(allowed.body.errors).toBeUndefined();
    }
    const denied = await query(active.token, '{ pendingJobs { id } }');
    expect(denied.body.data).toBeNull();
    expect(denied.body.errors).toHaveLength(1);
    expect(Number(denied.headers['retry-after'])).toBeGreaterThan(0);
  });
});
