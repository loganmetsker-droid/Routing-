import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Trovan marketing operator HTTP and PostgreSQL boundary', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (file: string) => require(join(process.cwd(), 'dist/backend/src', file));
  const schema = 'trovan6_marketing_operator';
  const secret = 'synthetic-marketing-operator-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  const settings: Record<string, string> = {
    JWT_SECRET: secret,
    TROVAN_OPERATOR_WORKOS_USER_IDS: 'user_synthetic_trovan_operator',
  };
  const config = { get: (key: string, fallback?: unknown) => settings[key] ?? fallback };
  let db: DataSource;
  let app: INestApplication;
  let entities: any[];
  let Organization: any; let User: any; let Membership: any; let Session: any; let Lead: any; let AuditLog: any;

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Lead = compiled('modules/marketing-leads/entities/marketing-lead.entity.js').MarketingLead;
    AuditLog = compiled('common/audit/audit-log.entity.js').AuditLog;
    const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    const Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    entities = [Organization, User, Membership, Session, Lead, AuditLog, Access, Revocation];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();

    const staffOrg = await db.getRepository(Organization).save({ name: 'Synthetic Trovan internal', slug: randomUUID() });
    settings.TROVAN_OPERATOR_ORGANIZATION_ID = staffOrg.id;
    const customerOrg = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    const staff = await identity(staffOrg.id, 'workos', 'user_synthetic_trovan_operator');
    const owner = await identity(customerOrg.id, 'workos', 'user_synthetic_customer_owner');
    const admin = await identity(customerOrg.id, 'workos', 'user_synthetic_customer_admin', 'ADMIN');
    identities = { staff, owner, admin };

    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const MarketingLeadsController = compiled('modules/marketing-leads/marketing-leads.controller.js').MarketingLeadsController;
    const MarketingLeadsService = compiled('modules/marketing-leads/marketing-leads.service.js').MarketingLeadsService;
    const WebsiteLeadBridgeController = compiled('modules/marketing-leads/website-lead-bridge.controller.js').WebsiteLeadBridgeController;
    const WebsiteLeadBridgeService = compiled('modules/marketing-leads/website-lead-bridge.service.js').WebsiteLeadBridgeService;
    const PlatformOperatorGuard = compiled('modules/marketing-leads/platform-operator.guard.js').PlatformOperatorGuard;
    const PostmarkEventsService = compiled('modules/marketing-leads/postmark-events.service.js').PostmarkEventsService;
    const module = await Test.createTestingModule({
      controllers: [MarketingLeadsController, WebsiteLeadBridgeController],
      providers: [
        PlatformOperatorGuard,
        { provide: ConfigService, useValue: config },
        { provide: getRepositoryToken(User), useValue: db.getRepository(User) },
        { provide: MarketingLeadsService, useValue: new MarketingLeadsService(db.getRepository(Lead), config) },
        { provide: WebsiteLeadBridgeService, useValue: new WebsiteLeadBridgeService(config) },
        { provide: PostmarkEventsService, useValue: { listBounces: async () => [] } },
        { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.use(compiled('common/http/request-context.middleware.js').requestContextMiddleware);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  async function identity(organizationId: string, authProvider: string, externalId: string, role = 'OWNER') {
    const user = await db.getRepository(User).save({
      email: `${randomUUID()}@example.test`, displayName: 'Synthetic identity', authProvider, externalId,
    });
    await db.getRepository(Membership).save({ userId: user.id, organizationId, role, roles: [role] });
    const providerSessionId = `session_${randomUUID()}`;
    const session = await db.getRepository(Session).save({ userId: user.id, organizationId,
      email: user.email, authProvider: 'workos', providerSessionId, roles: [role] });
    const token = signer.sign({ sub: user.id, email: user.email, sid: session.id,
      organizationId, roles: [role], authProvider: 'workos',
      authAudience: organizationId === settings.TROVAN_OPERATOR_ORGANIZATION_ID ? 'staff' : 'customer' }, { expiresIn: '1h' });
    return { user, session, token };
  }

  let identities: Record<string, Awaited<ReturnType<typeof identity>>>;

  it('gives new, duplicate, and honeypot submissions the same public response while retaining staff evidence', async () => {
    const email = `${randomUUID()}@example.test`;
    const payload = {
      name: 'Synthetic prospect', workEmail: email, company: 'Synthetic Fleet',
      fleetSize: '16–35', requestType: 'Book demo',
    };
    const server = app.getHttpServer();
    const first = await request(server).post('/api/marketing-leads').send(payload).expect(201);
    const duplicate = await request(server).post('/api/marketing-leads').send(payload).expect(201);
    const honeypotEmail = `${randomUUID()}@example.test`;
    const honeypot = await request(server).post('/api/marketing-leads')
      .send({ ...payload, workEmail: honeypotEmail, website: 'https://spam.example' }).expect(201);

    expect(first.body).toEqual({ accepted: true });
    expect(duplicate.body).toEqual(first.body);
    expect(honeypot.body).toEqual(first.body);

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const persisted = await fresh.getRepository(Lead).find({ where: { workEmail: email } });
      expect(persisted).toHaveLength(1);
      expect(persisted[0]).toMatchObject({ status: 'new', notificationStatus: 'skipped' });
      expect(await fresh.getRepository(Lead).countBy({ workEmail: honeypotEmail })).toBe(0);
      await request(server).get('/api/marketing-leads')
        .set('Authorization', `Bearer ${identities.staff.token}`)
        .expect(200).then(({ body }) => expect(body.leads).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: persisted[0].id, workEmail: email, notificationStatus: 'skipped' }),
        ])));
    } finally { await fresh.destroy(); }
  });

  it('keeps distinct requests when an unverified email matches an earlier submission', async () => {
    const email = `${randomUUID()}@example.test`;
    const first = { name: 'Synthetic visitor', workEmail: email, company: 'Unrelated Fleet',
      fleetSize: '16–35', requestType: 'Book demo', notes: 'First request' };
    const second = { ...first, name: 'Actual prospect', company: 'Actual Fleet',
      requestType: 'Implementation planning', notes: 'Need route onboarding next week' };
    const server = app.getHttpServer();
    const firstResponse = await request(server).post('/api/marketing-leads').send(first).expect(201);
    const secondResponse = await request(server).post('/api/marketing-leads').send(second).expect(201);
    expect(firstResponse.body).toEqual({ accepted: true });
    expect(secondResponse.body).toEqual(firstResponse.body);

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      const persisted = await fresh.getRepository(Lead).find({ where: { workEmail: email },
        order: { createdAt: 'ASC' } });
      expect(persisted).toHaveLength(2);
      expect(persisted.map(({ name, company, requestType, notes }) =>
        ({ name, company, requestType, notes }))).toEqual([
        { name: first.name, company: first.company, requestType: first.requestType, notes: first.notes },
        { name: second.name, company: second.company, requestType: second.requestType, notes: second.notes },
      ]);
      await request(server).get('/api/marketing-leads')
        .set('Authorization', `Bearer ${identities.staff.token}`)
        .expect(200).then(({ body }) => expect(body.leads).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: persisted[0].id, workEmail: email }),
          expect.objectContaining({ id: persisted[1].id, workEmail: email }),
        ])));
    } finally { await fresh.destroy(); }
  });

  it('stores only one exact lead from simultaneous submissions', async () => {
    const email = `${randomUUID()}@example.test`;
    const payload = { name: 'Synthetic prospect', workEmail: email, company: 'Synthetic Fleet',
      fleetSize: '16–35', requestType: 'Book demo', notes: 'Same request' };
    const service = new (compiled('modules/marketing-leads/marketing-leads.service.js').MarketingLeadsService)(
      db.getRepository(Lead), config);
    const results = await Promise.all([service.create(payload), service.create(payload)]);
    expect(results.filter(({ duplicate }) => duplicate)).toHaveLength(1);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Lead).countBy({ workEmail: email })).toBe(1);
    } finally { await fresh.destroy(); }
  });

  it('persists an approved staff status update and reads it from a fresh connection', async () => {
    const lead = await db.getRepository(Lead).save({ name: 'Synthetic lead',
      workEmail: `${randomUUID()}@example.test`, company: 'Synthetic Fleet', fleetSize: '11-50',
      requestType: 'Book demo', source: 'trytrovan.com', status: 'new', notificationStatus: 'skipped' });
    const server = app.getHttpServer();
    await request(server).get('/api/marketing-leads').set('Authorization', `Bearer ${identities.staff.token}`)
      .expect(200).then(({ body, headers }) => {
        expect(headers['cache-control']).toBe('no-store');
        expect(body.leads).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: lead.id, status: 'new' }),
        ]));
      });
    await request(server).patch(`/api/marketing-leads/${lead.id}`)
      .set('Authorization', `Bearer ${identities.staff.token}`)
      .set('x-request-id', 'marketing-status-pg-test')
      .send({ status: 'contacted' }).expect('Cache-Control', 'no-store').expect(200);
    await request(server).patch(`/api/marketing-leads/${lead.id}`)
      .set('Authorization', `Bearer ${identities.staff.token}`)
      .send({ status: 'contacted' }).expect(200);
    await request(server).get('/api/marketing-leads/postmark/bounces')
      .set('Authorization', `Bearer ${identities.staff.token}`)
      .expect('Cache-Control', 'no-store').expect(200);

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Lead).findOneByOrFail({ id: lead.id }))
        .toMatchObject({ status: 'contacted' });
      const auditRows = await fresh.getRepository(AuditLog).find({ where: {
        entityType: 'marketing_lead', entityId: lead.id, action: 'marketing_lead.status_changed',
      } });
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]).toMatchObject({
        organizationId: settings.TROVAN_OPERATOR_ORGANIZATION_ID,
        actorId: identities.staff.user.id,
        actorType: 'trovan_operator',
        source: 'marketing_leads',
        previousValue: { status: 'new' },
        newValue: { status: 'contacted', actorSessionId: identities.staff.session.id,
          requestId: 'marketing-status-pg-test' },
      });
      expect(auditRows[0].previousValue).toEqual({ status: 'new' });
      expect(auditRows[0].newValue).toEqual({ status: 'contacted',
        actorSessionId: identities.staff.session.id, requestId: 'marketing-status-pg-test' });
      await request(server).get('/api/marketing-leads?status=contacted')
        .set('Authorization', `Bearer ${identities.staff.token}`)
        .expect(200).then(({ body }) => expect(body.leads).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: lead.id, status: 'contacted' }),
        ])));
    } finally { await fresh.destroy(); }
  });

  it('rolls back a lead status change when its durable audit insert fails', async () => {
    const lead = await db.getRepository(Lead).save({ name: 'Synthetic audit rollback',
      workEmail: `${randomUUID()}@example.test`, company: 'Synthetic Fleet', fleetSize: '11-50',
      requestType: 'Book demo', source: 'trytrovan.com', status: 'new', notificationStatus: 'skipped' });
    const constraint = 'marketing_status_audit_failure_test';
    await db.query(`ALTER TABLE "${schema}"."audit_logs" ADD CONSTRAINT "${constraint}"
      CHECK (entity_id <> '${lead.id}')`);
    try {
      await request(app.getHttpServer()).patch(`/api/marketing-leads/${lead.id}`)
        .set('Authorization', `Bearer ${identities.staff.token}`)
        .send({ status: 'contacted' }).expect(500);
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect((await fresh.getRepository(Lead).findOneByOrFail({ id: lead.id })).status).toBe('new');
        expect(await fresh.getRepository(AuditLog).countBy({ entityType: 'marketing_lead', entityId: lead.id })).toBe(0);
      } finally { await fresh.destroy(); }
    } finally {
      await db.query(`ALTER TABLE "${schema}"."audit_logs" DROP CONSTRAINT "${constraint}"`);
    }
  });

  it.each(['owner', 'admin'])('denies customer %s reads and status changes', async (kind) => {
    const server = app.getHttpServer();
    const token = identities[kind].token;
    await request(server).get('/api/marketing-leads').set('Authorization', `Bearer ${token}`).expect(403);
    await request(server).patch(`/api/marketing-leads/${randomUUID()}`)
      .set('Authorization', `Bearer ${token}`).send({ status: 'closed' }).expect(403);
    await request(server).get('/api/marketing-leads/postmark/bounces')
      .set('Authorization', `Bearer ${token}`).expect(403);
  });

  it('rejects a revoked staff session before the operator guard can read leads', async () => {
    const revoked = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID,
      'workos', 'user_synthetic_trovan_operator');
    await db.getRepository(Session).update(revoked.session.id, { revokedAt: new Date() });
    await request(app.getHttpServer()).get('/api/marketing-leads')
      .set('Authorization', `Bearer ${revoked.token}`).expect(401);
    await request(app.getHttpServer()).patch(`/api/marketing-leads/${randomUUID()}`)
      .set('Authorization', `Bearer ${revoked.token}`)
      .send({ status: 'closed' }).expect(401);
  });

  it('keeps a website receipt unchanged for fleet roles and after the viewing staff login is revoked', async () => {
    const { websiteIntakeMemory } = require('../scripts/fixtures/website-intake-memory.mjs');
    const website = require('../workers/site.mjs').default;
    const bridge = require('../workers/website-lead-bridge.mjs').default;
    const local = websiteIntakeMemory();
    const key = randomBytes(32).toString('hex');
    const env = { LEADS_DB: local.binding, WEBSITE_LEAD_BRIDGE_ENV: 'staging',
      WEBSITE_LEAD_BRIDGE_INERT: 'false', WEBSITE_LEAD_BRIDGE_SECRET: key }; // local worker objects only; no Postmark
    const configForCase = { TROVAN_WEBSITE_LEAD_BRIDGE_ENABLED: 'true', TROVAN_WEBSITE_LEAD_BRIDGE_ENV: 'staging',
      TROVAN_WEBSITE_LEAD_BRIDGE_SECRET: key, TROVAN_WEBSITE_LEAD_BRIDGE_ACCESS_ID: 'local-receipt-test',
      TROVAN_WEBSITE_LEAD_BRIDGE_ACCESS_SECRET: 'only-used-in-memory' };
    const seen: string[] = [];
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin !== 'https://intake-bridge-stage.trytrovan.com') throw new Error('No network in this fixture');
      seen.push(req.method);
      return bridge.fetch(req, env);
    });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      Object.assign(settings, configForCase);
      const receipt = await website.fetch(new Request('https://fixture.example.test/api/marketing-leads', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ name: 'Fixture Buyer', company: 'Synthetic Buyer Fleet', workEmail: 'buyer@example.test',
          requestType: 'Support', fleetSize: '16–35', notes: 'Not for the read model' }),
      }), env);
      expect(receipt.status).toBe(201);
      const { id } = await receipt.json();
      const route = '/api/marketing-leads/website/' + id;
      const server = app.getHttpServer();
      const get = (token: string) => request(server).get(route).auth(token, { type: 'bearer' });
      const close = (token: string, version: string) => request(server).patch(route)
        .auth(token, { type: 'bearer' }).send({ updatedAt: version });

      // A separately issued disposable login is the only one revoked.
      const viewingStaff = await identity(settings.TROVAN_OPERATOR_ORGANIZATION_ID, 'workos', 'user_synthetic_trovan_operator');
      const initial = (await get(viewingStaff.token).expect(200)).body.receipt;
      expect(initial).toMatchObject({ id, source: 'website', company: 'Synthetic Buyer Fleet', status: 'new', notificationStatus: 'skipped' });
      expect(initial).not.toHaveProperty('workEmail');
      for (const user of [identities.owner, identities.admin]) {
        const denied = await get(user.token).expect(403);
        expect(denied.body.receipt).toBeUndefined();
        expect(denied.headers['x-trovan-website-receipt-miss']).toBeUndefined();
        await close(user.token, initial.updatedAt).expect(403);
      }
      await fresh.getRepository(Session).update(viewingStaff.session.id, { revokedAt: new Date() });
      await get(viewingStaff.token).expect(401);
      await close(viewingStaff.token, initial.updatedAt).expect(401);
      expect(seen).toEqual(['GET']);
      expect(local.db.prepare('SELECT status, updated_at AS version FROM marketing_leads WHERE id = ?').get(id))
        .toMatchObject({ status: 'new', version: initial.updatedAt });
      expect(local.db.prepare('SELECT COUNT(*) AS n FROM website_lead_close_audit WHERE receipt_id = ?').get(id).n).toBe(0);

      // Positive control: the current, separately approved staff login can
      // close *that same version*, and a new request sees one attributable audit.
      await close(identities.staff.token, initial.updatedAt).expect(200);
      expect((await get(identities.staff.token).expect(200)).body.receipt.status).toBe('closed');
      expect(local.db.prepare('SELECT actor_id FROM website_lead_close_audit WHERE receipt_id = ?').all(id))
        .toEqual([{ actor_id: identities.staff.user.id }]);
      expect(seen).toEqual(['GET', 'PATCH', 'GET']);
    } finally {
      for (const name of Object.keys(configForCase)) delete settings[name];
      transport.mockRestore();
      await fresh.destroy();
      local.db.close();
    }
  });
});
