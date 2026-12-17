import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Logger, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Audit integrity with PostgreSQL and signed HTTP sessions', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const secret = 'synthetic-audit-regression-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  const schema = 'trovan6_audit_integrity';
  let db: DataSource; let app: INestApplication; let audit: any;
  let Log: any; let Session: any; let User: any; let Membership: any; let Access: any;
  let entities: any[];
  const config = { get: (key: string, fallback?: unknown) => key === 'JWT_SECRET' ? secret : fallback };

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    entities = [Log, Session, User, Membership, Access];
    db = new DataSource({ type: 'postgres', url, schema, entities });
    await db.initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_audit_integrity');
    await db.synchronize();
    const AuditService = compiled('common/audit/audit.service.js').AuditService;
    const AuditController = compiled('common/audit/audit.controller.js').AuditController;
    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const RolesGuard = compiled('common/guards/roles.guard.js').RolesGuard;
    audit = new AuditService(db.getRepository(Log), config);
    const module = await Test.createTestingModule({
      controllers: [AuditController],
      providers: [
        { provide: AuditService, useValue: audit },
        { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new RolesGuard(reflector), inject: [Reflector] },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  async function identity(role = 'DISPATCHER') {
    const organizationId = randomUUID();
    const user = await db.getRepository(User).save({
      email: `${randomUUID()}@example.test`, displayName: 'Synthetic audit operator', isActive: true,
    });
    await db.getRepository(Membership).save({ userId: user.id, organizationId, role, roles: [role] });
    return { user, organizationId, role };
  }

  async function session(principal: Awaited<ReturnType<typeof identity>>) {
    const record = await db.getRepository(Session).save({ userId: principal.user.id,
      email: principal.user.email, organizationId: principal.organizationId, roles: [principal.role] });
    return signer.sign({ sub: principal.user.id, email: principal.user.email,
      organizationId: principal.organizationId, roles: [principal.role], sid: record.id }, { expiresIn: '1h' });
  }

  function record(organizationId: string | undefined, entityId = randomUUID(), entityType = 'route') {
    return audit.record({ actorId: 'synthetic-operator', actorType: 'user', entityType,
      entityId, action: 'route.updated', source: 'user', newValue: { status: 'pending' },
      metadata: { organizationId } });
  }

  it('reads a recorded dispatch update in a fresh signed session and excludes foreign/global history', async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const own = await identity(); const other = await identity();
    const firstToken = await session(own);
    const first = await request(app.getHttpServer()).get('/api/audit').auth(firstToken, { type: 'bearer' }).expect(200);
    expect(first.body.entries).toEqual([]);

    const id = randomUUID();
    const DispatchController = compiled('modules/dispatch/dispatch.controller.js').DispatchController;
    const route = { id, status: 'pending' };
    const dispatch = new DispatchController({ update: async () => route,
      presentRoute: (value: unknown) => value, getOptimizerHealth: () => ({ status: 'synthetic' }) }, {}, audit);
    await dispatch.partialUpdate({ user: { userId: own.user.id, organizationId: own.organizationId } }, id, { status: 'pending' });
    const foreignId = randomUUID(); const globalId = randomUUID();
    record(other.organizationId, foreignId); record(undefined, globalId);
    await vi.waitFor(async () => expect(await db.getRepository(Log).count({
      where: [{ entityId: id }, { entityId: foreignId }, { entityId: globalId }],
    })).toBe(3));

    const freshToken = await session(own);
    expect(freshToken).not.toBe(firstToken);
    const list = await request(app.getHttpServer()).get(`/api/audit?organizationId=${other.organizationId}`)
      .auth(freshToken, { type: 'bearer' }).expect(200);
    expect(list.body.entries.map((entry: any) => entry.entityId)).toEqual([id]);
    const overview = await request(app.getHttpServer()).get('/api/audit/overview')
      .auth(freshToken, { type: 'bearer' }).expect(200);
    expect(overview.body.counts).toEqual({ totalEntries: 1, last24hEntries: 1, last7dEntries: 1 });
    expect(overview.body.recentEntries.map((entry: any) => entry.entityId)).toEqual([id]);
    const foreign = await request(app.getHttpServer()).get('/api/audit')
      .auth(await session(other), { type: 'bearer' }).expect(200);
    expect(foreign.body.entries.map((entry: any) => entry.entityId)).toEqual([foreignId]);

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: id })).toMatchObject({
        organizationId: own.organizationId, actorId: own.user.id, newValue: { status: 'pending' },
      });
    } finally { await fresh.destroy(); }
  });

  it('keeps all database events after the memory cache evicts older entries', async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const organizationId = randomUUID(); const oldestId = randomUUID();
    record(organizationId, oldestId, 'evicted');
    for (let index = 0; index < 500; index += 1) record(organizationId);
    expect(audit.entries).toHaveLength(500);
    expect(audit.list(500).some((entry: any) => entry.entityId === oldestId)).toBe(false);
    await vi.waitFor(async () => expect(await db.getRepository(Log).countBy({ organizationId })).toBe(501), { timeout: 10_000 });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const AuditService = compiled('common/audit/audit.service.js').AuditService;
      const persisted = await new AuditService(fresh.getRepository(Log), config).listPersisted({ organizationId, entityType: 'evicted' });
      expect(persisted.map((entry: any) => entry.entityId)).toEqual([oldestId]);
      expect(await fresh.getRepository(Log).countBy({ organizationId })).toBe(501);
    } finally { await fresh.destroy(); }
  });

  it('preserves existing anonymous/driver denials and viewer reads', async () => {
    for (const endpoint of ['/api/audit', '/api/audit/overview']) {
      await request(app.getHttpServer()).get(endpoint).expect(401);
      await request(app.getHttpServer()).get(endpoint).auth(await session(await identity('DRIVER')), { type: 'bearer' }).expect(403);
      await request(app.getHttpServer()).get(endpoint).auth(await session(await identity('VIEWER')), { type: 'bearer' }).expect(200);
    }
  });
});
