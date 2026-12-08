import { CanActivate, ExecutionContext, INestApplication, Injectable } from '@nestjs/common';
import { createRequire } from 'node:module';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { vi } from 'vitest';
import { ApiExceptionFilter } from '../../common/api/api-exception.filter';
import { AppUser } from '../organizations/entities/app-user.entity';
import { MarketingLeadsController } from './marketing-leads.controller';
import { MarketingLeadsService } from './marketing-leads.service';
import { PlatformOperatorGuard } from './platform-operator.guard';
import { PostmarkEventsService } from './postmark-events.service';
import { WebsiteLeadBridgeController } from './website-lead-bridge.controller';
import { WebsiteLeadBridgeService } from './website-lead-bridge.service';

const staffId = '1b0f22a9-9d82-4cea-82be-e91a29e02f40';

@Injectable()
class SyntheticSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const identity = request.headers['x-test-identity'];
    if (identity === 'owner' || identity === 'admin') {
      request.user = { userId: `tenant-${identity}`, organizationId: 'customer-org', roles: [identity.toUpperCase()] };
    } else if (identity === 'staff') {
      request.user = { userId: 'staff-user', sessionId: 'staff-session', organizationId: 'trovan-org',
        roles: ['OWNER'], authProvider: 'workos', authAudience: 'staff' };
    } else if (identity === 'bridge-staff' || identity === 'bridge-staff-fresh') {
      request.user = { userId: staffId, sessionId: identity, organizationId: 'trovan-org',
        authProvider: 'workos', authAudience: 'staff' };
    } else if (identity === 'staff-customer-login') {
      request.user = { userId: 'staff-user', organizationId: 'trovan-org', roles: ['OWNER'], authProvider: 'workos', authAudience: 'customer' };
    } else if (identity === 'staff-local-login') {
      request.user = { userId: 'staff-user', organizationId: 'trovan-org', roles: ['OWNER'], authProvider: 'local-config', authAudience: 'customer' };
    } else if (identity === 'staff-customer-org') {
      request.user = { userId: 'staff-user', organizationId: 'customer-org', roles: ['OWNER'] };
    }
    return true;
  }
}

describe('Trovan marketing lead operator boundary (HTTP)', () => {
  let app: INestApplication;
  const findOne = vi.fn();
  const list = vi.fn(async (): Promise<unknown[]> => []);
  const updateStatus = vi.fn(async () => ({ id: 'lead-1', status: 'closed' }));
  const listBounces = vi.fn(async () => []);
  const create = vi.fn(async () => ({ id: 'lead-1', duplicate: false, notificationStatus: 'skipped' }));
  const recordBounce = vi.fn(async () => ({ duplicate: false, event: { id: 'bounce-1', messageId: 'message-1' } }));
  const settings: Record<string, string> = {
    TROVAN_OPERATOR_ORGANIZATION_ID: 'trovan-org',
    TROVAN_OPERATOR_WORKOS_USER_IDS: 'user_staff-workos',
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [MarketingLeadsController, WebsiteLeadBridgeController],
      providers: [
        PlatformOperatorGuard,
        WebsiteLeadBridgeService,
        { provide: APP_GUARD, useClass: SyntheticSessionGuard },
        { provide: getRepositoryToken(AppUser), useValue: { findOne } },
        { provide: ConfigService, useValue: { get: (key: string) => settings[key] } },
        { provide: MarketingLeadsService, useValue: { list, updateStatus, create } },
        { provide: PostmarkEventsService, useValue: { listBounces, recordBounce, assertAuthorized: vi.fn() } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
  });

  beforeEach(() => {
    findOne.mockReset();
    findOne.mockResolvedValue({ id: 'staff-user', authProvider: 'workos', externalId: 'user_staff-workos', isActive: true });
    list.mockClear();
    updateStatus.mockClear();
    listBounces.mockClear();
    create.mockClear();
    recordBounce.mockClear();
    settings.TROVAN_OPERATOR_ORGANIZATION_ID = 'trovan-org';
    settings.TROVAN_OPERATOR_WORKOS_USER_IDS = 'user_staff-workos';
  });

  afterAll(async () => { await app?.close(); });

  it.each(['owner', 'admin'])('denies a customer %s every global operator route', async (identity) => {
    const server = app.getHttpServer();
    await request(server).get('/api/marketing-leads').set('x-test-identity', identity).expect(403);
    await request(server).patch('/api/marketing-leads/lead-1').set('x-test-identity', identity).send({ status: 'closed' }).expect(403);
    await request(server).get('/api/marketing-leads/postmark/bounces').set('x-test-identity', identity).expect(403);
    expect(list).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
    expect(listBounces).not.toHaveBeenCalled();
  });

  it('denies anonymous and a staff identity presented in a customer organization', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/marketing-leads').expect(401);
    await request(server).patch('/api/marketing-leads/lead-1').send({ status: 'closed' }).expect(401);
    await request(server).get('/api/marketing-leads').set('x-test-identity', 'staff-customer-org').expect(403);
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it.each(['staff-customer-login', 'staff-local-login'])('denies an approved operator identity from the %s channel', async (identity) => {
    await request(app.getHttpServer()).get('/api/marketing-leads').set('x-test-identity', identity).expect(403);
    expect(list).not.toHaveBeenCalled();
  });

  it('denies inactive, non-WorkOS, unapproved, and unconfigured staff', async () => {
    const server = app.getHttpServer();
    for (const user of [
      { authProvider: 'workos', externalId: 'user_staff-workos', isActive: false },
      { authProvider: 'local-config', externalId: 'user_staff-workos', isActive: true },
      { authProvider: 'workos', externalId: 'user_other', isActive: true },
    ]) {
      findOne.mockResolvedValueOnce({ id: 'staff-user', ...user });
      await request(server).get('/api/marketing-leads').set('x-test-identity', 'staff').expect(403);
    }
    delete settings.TROVAN_OPERATOR_WORKOS_USER_IDS;
    await request(server).get('/api/marketing-leads').set('x-test-identity', 'staff').expect(403);
  });

  it('allows an approved staff session and leaves public intake and Postmark webhook routes available', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/marketing-leads').set('x-test-identity', 'staff').expect(200);
    await request(server).patch('/api/marketing-leads/lead-1').set('x-test-identity', 'staff').send({ status: 'closed' }).expect(200);
    await request(server).get('/api/marketing-leads/postmark/bounces').set('x-test-identity', 'staff').expect(200);
    await request(server).post('/api/marketing-leads').send({}).expect(201);
    await request(server).post('/api/marketing-leads/postmark/bounces').send({}).expect(201);
    expect(list).toHaveBeenCalledTimes(1);
    expect(updateStatus).toHaveBeenCalledTimes(1);
    expect(updateStatus).toHaveBeenCalledWith('lead-1', 'closed', {
      actorId: 'staff-user', actorSessionId: 'staff-session',
      operatorOrganizationId: 'trovan-org', requestId: undefined,
    });
    expect(listBounces).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(recordBounce).toHaveBeenCalledTimes(1);
  });

  it('does not expose lead identity or notification state through public intake', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/marketing-leads').send({}).expect(201);

    expect(response.body).toEqual({ accepted: true });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('reads the same Worker receipt through the guarded staff route with a local-only binding', async () => {
    const load = createRequire(import.meta.url);
    const { websiteIntakeMemory } = load('../../../../scripts/fixtures/website-intake-memory.mjs');
    const { default: website } = load('../../../../workers/site.mjs');
    const { findWebsiteLeadReceipt } = load('../../../../workers/website-lead-readback.mjs');
    const { db, binding } = websiteIntakeMemory();
    try {
      const result = await website.fetch(new Request('https://fixture.example.test/api/marketing-leads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          name: 'Fixture Buyer', company: 'Synthetic Fleet', workEmail: 'test@example.test',
          requestType: 'Privacy Rights Request', fleetSize: '16–35', notes: 'Not for readback',
        }),
      }), { LEADS_DB: binding });
      expect(result.status).toBe(201);
      const receipt = await result.json();
      // Only this test supplies the same in-memory binding to the real Nest
      // controller/guard. The deployed Postgres service is not rewired.
      list.mockImplementationOnce(async () => [await findWebsiteLeadReceipt(binding, receipt.id)]);
      const server = app.getHttpServer();
      await request(server).get('/api/marketing-leads').expect(401);
      for (const identity of ['owner', 'admin', 'staff-customer-login', 'staff-customer-org']) {
        await request(server).get('/api/marketing-leads').set('x-test-identity', identity).expect(403);
      }
      findOne.mockResolvedValueOnce({ id: 'staff-user', authProvider: 'workos', externalId: 'user_staff-workos', isActive: false });
      await request(server).get('/api/marketing-leads').set('x-test-identity', 'staff').expect(403);
      expect(list).not.toHaveBeenCalled();
      const read = await request(server).get('/api/marketing-leads').set('x-test-identity', 'staff')
        .expect('Cache-Control', 'no-store').expect(200);
      expect(read.body.leads).toEqual([{
        id: receipt.id, company: 'Synthetic Fleet', requestType: 'Privacy Rights Request',
        notificationStatus: 'skipped', createdAt: expect.any(String),
      }]);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('closes and audits the exact website receipt through the real local bridge, then reads it in a fresh Staff request', async () => {
    const load = createRequire(import.meta.url);
    const { websiteIntakeMemory } = load('../../../../scripts/fixtures/website-intake-memory.mjs');
    const { default: website } = load('../../../../workers/site.mjs');
    const { default: bridge } = load('../../../../workers/website-lead-bridge.mjs');
    const { db, binding } = websiteIntakeMemory();
    const key = 'a'.repeat(64);
    const env = { LEADS_DB: binding, WEBSITE_LEAD_BRIDGE_ENV: 'staging', WEBSITE_LEAD_BRIDGE_SECRET: key };
    let fixtureInert: 'false' | undefined;
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const call = new Request(input, init);
      expect(new URL(call.url).origin).toBe('https://intake-bridge-stage.trytrovan.com');
      expect(call.headers.get('CF-Access-Client-Id')).toBe('fixture-service');
      expect(call.redirect).toBe('error');
      return bridge.fetch(call, { ...env, WEBSITE_LEAD_BRIDGE_INERT: fixtureInert });
    });
    try {
      const accepted = await website.fetch(new Request('https://fixture.example.test/api/marketing-leads', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          name: 'Private Buyer', company: 'Synthetic Website Fleet', workEmail: 'test@example.test',
          requestType: 'Support', fleetSize: '16–35', notes: 'Private note',
        }),
      }), env);
      expect(accepted.status).toBe(201);
      const { id } = await accepted.json();
      const route = '/api/marketing-leads/website/' + id;
      const server = app.getHttpServer();
      const asStaff = 'bridge-staff';
      await request(server).get(route).set('x-test-identity', asStaff).expect(503);
      expect(transport).not.toHaveBeenCalled();
      Object.assign(settings, {
        TROVAN_WEBSITE_LEAD_BRIDGE_ENABLED: 'true', TROVAN_WEBSITE_LEAD_BRIDGE_ENV: 'staging',
        TROVAN_WEBSITE_LEAD_BRIDGE_SECRET: key, TROVAN_WEBSITE_LEAD_BRIDGE_ACCESS_ID: 'fixture-service',
        TROVAN_WEBSITE_LEAD_BRIDGE_ACCESS_SECRET: 'fixture-access-secret',
      });
      await request(server).get(route).expect(401);
      for (const identity of ['owner', 'admin', 'staff-customer-login', 'staff-customer-org']) {
        await request(server).get(route).set('x-test-identity', identity).expect(403);
        await request(server).patch(route).set('x-test-identity', identity).send({ updatedAt: new Date().toISOString() }).expect(403);
      }
      expect(transport).not.toHaveBeenCalled();
      await request(server).get(route).set('x-test-identity', asStaff).expect(503);
      expect(transport).toHaveBeenCalledTimes(1);
      // Activate only this in-memory Worker after proving it refuses access by default.
      fixtureInert = 'false';
      const initial = (await request(server).get(route).set('x-test-identity', asStaff)
        .expect('Cache-Control', 'no-store').expect(200)).body.receipt;
      const missingId = crypto.randomUUID();
      const missingRoute = '/api/marketing-leads/website/' + missingId;
      for (const wrong of [
        Response.json({ message: 'Website receipt not found.' }, { status: 404 }),
        Response.json({ code: 'WEBSITE_RECEIPT_NOT_FOUND_V1', receiptId: id }, { status: 404 }),
        new Response(JSON.stringify({ code: 'WEBSITE_RECEIPT_NOT_FOUND_V1', receiptId: missingId }), {
          status: 404, headers: { 'Content-Type': 'application/json-invalid' },
        }),
      ]) {
        transport.mockResolvedValueOnce(wrong);
        const unavailable = await request(server).get(missingRoute).set('x-test-identity', asStaff).expect(503);
        expect(unavailable.headers['x-trovan-website-receipt-miss']).toBeUndefined();
      }
      const miss = await request(server).get(missingRoute).set('x-test-identity', asStaff)
        .expect('X-Trovan-Website-Receipt-Miss', missingId).expect(404);
      expect(miss.body.error?.message).toBe('Website receipt not found.');
      expect(initial).toMatchObject({ id, source: 'website', company: 'Synthetic Website Fleet', status: 'new' });
      expect(initial).not.toHaveProperty('workEmail');
      await request(server).patch(route).set('x-test-identity', asStaff)
        .send({ updatedAt: initial.updatedAt, actorId: crypto.randomUUID() }).expect(400);
      await request(server).patch(route).set('x-test-identity', asStaff)
        .send({ updatedAt: '2020-01-01T00:00:00.000Z' }).expect(409);
      expect(db.prepare('SELECT COUNT(*) AS total FROM website_lead_close_audit').get().total).toBe(0);
      await request(server).patch(route).set('x-test-identity', asStaff)
        .send({ updatedAt: initial.updatedAt }).expect(200);
      await request(server).patch(route).set('x-test-identity', asStaff)
        .send({ updatedAt: initial.updatedAt }).expect(200); // same terminal result, no second audit
      const latest = await request(server).get(route).set('x-test-identity', 'bridge-staff-fresh').expect(200);
      expect(latest.body.receipt).toMatchObject({ id, status: 'closed', source: 'website' });
      const events = db.prepare('SELECT receipt_id, actor_id, previous_status FROM website_lead_close_audit').all();
      expect(events).toEqual([{ receipt_id: id, actor_id: staffId, previous_status: 'new' }]);
      expect(list).not.toHaveBeenCalled();
      expect(updateStatus).not.toHaveBeenCalled();
    } finally {
      for (const name of Object.keys(settings).filter(name => name.startsWith('TROVAN_WEBSITE_LEAD_BRIDGE_'))) delete settings[name];
      transport.mockRestore();
      db.close();
    }
  });
});
