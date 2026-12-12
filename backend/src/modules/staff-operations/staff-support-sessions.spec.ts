import { CanActivate, ExecutionContext, INestApplication, Injectable, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { vi } from 'vitest';
import { AppUser } from '../organizations/entities/app-user.entity';
import { PlatformOperatorGuard } from '../marketing-leads/platform-operator.guard';
import { StaffSupportSessionsController } from './staff-support-sessions.controller';
import { StaffSupportSessionsService } from './staff-support-sessions.service';

@Injectable()
class SyntheticSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    if (req.headers['x-test-identity'] === 'staff') req.user = {
      userId: '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183',
      sessionId: '57033f77-6c41-458b-b86a-38d9ed22c6d3',
      organizationId: '3837572a-6851-41dc-b930-aa10b29990a1',
      authProvider: 'workos',
      authAudience: 'staff',
    };
    if (req.headers['x-test-identity'] === 'owner') req.user = {
      userId: '5854d6a5-154d-478c-827d-01067220bfd0',
      sessionId: '24c12410-a7c3-4e06-9050-118fdcfcb46e',
      organizationId: 'a3bbc3cd-1597-45ce-8803-04307d179a82',
    };
    return true;
  }
}

describe('staff support-session API boundary', () => {
  const targetId = 'a3bbc3cd-1597-45ce-8803-04307d179a82';
  const supportId = '1a335bd9-c455-428e-8841-9d69a55f6200';
  const start = vi.fn(async () => ({ id: supportId, workspaceAccessEnabled: false }));
  const get = vi.fn(async () => ({ id: supportId, workspaceAccessEnabled: false }));
  const end = vi.fn(async () => ({ id: supportId, revokedAt: '2026-09-23T00:00:00Z', workspaceAccessEnabled: false }));
  const readOrganizationProfile = vi.fn(async () => ({ organization: { id: targetId },
    supportSession: { id: supportId } }));
  const readRecentJobs = vi.fn(async () => ({ jobs: [], supportSession: { id: supportId } }));
  const readRecentCustomers = vi.fn(async () => ({ customers: [], supportSession: { id: supportId } }));
  const readRecentRoutes = vi.fn(async () => ({ routes: [], supportSession: { id: supportId } }));
  const readUnresolvedExceptions = vi.fn(async () => ({ exceptions: [], supportSession: { id: supportId } }));
  const acknowledgeException = vi.fn(async () => ({ exception: { id: targetId, status: 'ACKNOWLEDGED', revision: 2 },
    supportSession: { id: supportId } }));
  const renameCustomer = vi.fn(async () => ({ customer: { id: targetId, name: 'Corrected name' },
    supportSession: { id: supportId } }));
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [StaffSupportSessionsController],
      providers: [
        PlatformOperatorGuard,
        { provide: APP_GUARD, useClass: SyntheticSessionGuard },
        { provide: getRepositoryToken(AppUser), useValue: { findOne: async () => ({
          isActive: true, authProvider: 'workos', externalId: 'approved-workos-id',
        }) } },
        { provide: ConfigService, useValue: { get: (key: string) => ({
          TROVAN_OPERATOR_ORGANIZATION_ID: '3837572a-6851-41dc-b930-aa10b29990a1',
          TROVAN_OPERATOR_WORKOS_USER_IDS: 'approved-workos-id',
        })[key] } },
        { provide: StaffSupportSessionsService, useValue: { start, get, end,
          readOrganizationProfile, readRecentJobs, readRecentCustomers, readRecentRoutes,
          readUnresolvedExceptions, acknowledgeException, renameCustomer } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { start.mockClear(); get.mockClear(); end.mockClear();
    readOrganizationProfile.mockClear(); readRecentJobs.mockClear();
    readRecentCustomers.mockClear(); readRecentRoutes.mockClear();
    readUnresolvedExceptions.mockClear(); acknowledgeException.mockClear(); renameCustomer.mockClear(); });

  it('denies anonymous and customer-owner access to all lifecycle routes', async () => {
    const server = app.getHttpServer();
    const body = { organizationId: targetId, reason: 'Investigating customer support issue' };
    await request(server).post('/api/staff/support-sessions').send(body).expect(401);
    await request(server).post('/api/staff/support-sessions').set('x-test-identity', 'owner').send(body).expect(403);
    await request(server).get(`/api/staff/support-sessions/${supportId}`).set('x-test-identity', 'owner').expect(403);
    await request(server).delete(`/api/staff/support-sessions/${supportId}`).set('x-test-identity', 'owner').expect(403);
    await request(server).get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/profile`)
      .set('x-test-identity', 'owner').expect(403);
    await request(server).get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/jobs`)
      .set('x-test-identity', 'owner').expect(403);
    await request(server).get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/customers`)
      .set('x-test-identity', 'owner').expect(403);
    await request(server).get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/exceptions`)
      .set('x-test-identity', 'owner').expect(403);
    await request(server).patch(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/exceptions/${targetId}/acknowledge`)
      .set('x-test-identity', 'owner').send({ expectedRevision: 1 }).expect(403);
    await request(server).patch(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/customers/${targetId}/name`)
      .set('x-test-identity', 'owner').send({ expectedName: 'Old name', name: 'Corrected name' }).expect(403);
    expect(start).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expect(readOrganizationProfile).not.toHaveBeenCalled();
    expect(readRecentJobs).not.toHaveBeenCalled();
    expect(readRecentCustomers).not.toHaveBeenCalled();
    expect(readUnresolvedExceptions).not.toHaveBeenCalled();
    expect(acknowledgeException).not.toHaveBeenCalled();
    expect(renameCustomer).not.toHaveBeenCalled();
  });

  it('passes the verified staff login, target, and validated name correction to support operations', async () => {
    const capability = 'c'.repeat(43);
    await request(app.getHttpServer())
      .get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/customers`)
      .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
      .expect(200, { customers: [], supportSession: { id: supportId } });
    expect(readRecentCustomers).toHaveBeenCalledWith(supportId, targetId,
      '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183', '57033f77-6c41-458b-b86a-38d9ed22c6d3',
      capability, undefined, undefined);

    const body = { expectedName: 'Old name', name: 'Corrected name' };
    await request(app.getHttpServer())
      .patch(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/customers/${targetId}/name`)
      .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
      .send(body).expect(200, { customer: { id: targetId, name: 'Corrected name' },
        supportSession: { id: supportId } });
    expect(renameCustomer).toHaveBeenCalledWith(supportId, targetId, targetId,
      '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183', '57033f77-6c41-458b-b86a-38d9ed22c6d3',
      capability, body, undefined);
    await request(app.getHttpServer())
      .patch(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/customers/${targetId}/name`)
      .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
      .send({ ...body, organizationId: targetId }).expect(400);
    expect(renameCustomer).toHaveBeenCalledTimes(1);
  });

  it('passes only the verified staff login and explicit target to recent-job support reads', async () => {
    const capability = 'b'.repeat(43);
    await request(app.getHttpServer())
      .get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/jobs`)
      .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
      .expect(200, { jobs: [], supportSession: { id: supportId } });
    expect(readRecentJobs).toHaveBeenCalledWith(supportId, targetId,
      '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183', '57033f77-6c41-458b-b86a-38d9ed22c6d3',
      capability, undefined, undefined);
  });

  it('passes only verified staff identity, target, capability, and cursor to exception reads', async () => {
    const capability = 'e'.repeat(43);
    const cursor = 'validCursor_123';
    await request(app.getHttpServer())
      .get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/exceptions?after=${cursor}`)
      .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
      .expect(200, { exceptions: [], supportSession: { id: supportId } });
    expect(readUnresolvedExceptions).toHaveBeenCalledWith(supportId, targetId,
      '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183', '57033f77-6c41-458b-b86a-38d9ed22c6d3',
      capability, undefined, cursor);
  });

  it('validates and forwards a no-store exception acknowledgement only for Trovan staff', async () => {
    const capability = 'e'.repeat(43);
    const path = `/api/staff/support-sessions/${supportId}/organizations/${targetId}/exceptions/${targetId}/acknowledge`;
    await request(app.getHttpServer()).patch(path).set('x-test-identity', 'staff')
      .set('x-trovan-support-capability', capability).send({ expectedRevision: 0 }).expect(400);
    await request(app.getHttpServer()).patch(path).set('x-test-identity', 'staff')
      .set('x-trovan-support-capability', capability).send({ expectedRevision: 1, extra: 'deny' }).expect(400);
    expect(acknowledgeException).not.toHaveBeenCalled();
    const result = await request(app.getHttpServer()).patch(path).set('x-test-identity', 'staff')
      .set('x-trovan-support-capability', capability).send({ expectedRevision: 1 }).expect(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body.exception).toMatchObject({ id: targetId, status: 'ACKNOWLEDGED' });
    expect(acknowledgeException).toHaveBeenCalledWith(supportId, targetId, targetId,
      '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183', '57033f77-6c41-458b-b86a-38d9ed22c6d3',
      capability, { expectedRevision: 1 }, undefined);
  });

  it('forwards each continuation cursor only within the explicit support target', async () => {
    const capability = 'd'.repeat(43);
    for (const [kind, reader] of [
      ['jobs', readRecentJobs], ['customers', readRecentCustomers], ['routes', readRecentRoutes],
    ] as const) {
      await request(app.getHttpServer())
        .get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/${kind}?after=cursorA`)
        .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
        .expect(200);
      expect(reader).toHaveBeenCalledWith(supportId, targetId,
        '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183', '57033f77-6c41-458b-b86a-38d9ed22c6d3',
        capability, undefined, 'cursorA');
    }
  });

  it('passes the staff login, target path, and support secret to the scoped read', async () => {
    const capability = 'a'.repeat(43);
    await request(app.getHttpServer())
      .get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/profile`)
      .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
      .expect(200, { organization: { id: targetId }, supportSession: { id: supportId } });
    expect(readOrganizationProfile).toHaveBeenCalledWith(supportId, targetId,
      '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183', '57033f77-6c41-458b-b86a-38d9ed22c6d3',
      capability, undefined);
  });

  it('binds start/end to the verified staff session and never returns workspace access', async () => {
    const server = app.getHttpServer();
    const body = { organizationId: targetId, reason: 'Investigating customer support issue', ticketReference: 'SUP-10' };
    await request(server).post('/api/staff/support-sessions').set('x-test-identity', 'staff')
      .send(body).expect(201, { id: supportId, workspaceAccessEnabled: false });
    expect(start).toHaveBeenCalledWith('6ef47fca-00d9-436e-8e8b-fc8bf6c6c183',
      '57033f77-6c41-458b-b86a-38d9ed22c6d3', body, undefined);
    await request(server).get(`/api/staff/support-sessions/${supportId}`)
      .set('x-test-identity', 'staff').expect(200, { id: supportId, workspaceAccessEnabled: false });
    expect(get).toHaveBeenCalledWith(supportId, '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183',
      '57033f77-6c41-458b-b86a-38d9ed22c6d3');
    await request(server).delete(`/api/staff/support-sessions/${supportId}`)
      .set('x-test-identity', 'staff').expect(200);
    expect(end).toHaveBeenCalledWith(supportId, '6ef47fca-00d9-436e-8e8b-fc8bf6c6c183',
      '57033f77-6c41-458b-b86a-38d9ed22c6d3', undefined);
  });

  it('prevents caching of support capability and customer-read responses', async () => {
    const server = app.getHttpServer();
    const capability = 'c'.repeat(43);
    const responses = [
      await request(server).post('/api/staff/support-sessions')
        .set('x-test-identity', 'staff')
        .send({ organizationId: targetId, reason: 'Investigating customer support issue' }),
      await request(server).get(`/api/staff/support-sessions/${supportId}`)
        .set('x-test-identity', 'staff'),
      await request(server).get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/profile`)
        .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability),
      await request(server).get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/jobs`)
        .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability),
      await request(server).get(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/customers`)
        .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability),
      await request(server).patch(`/api/staff/support-sessions/${supportId}/organizations/${targetId}/customers/${targetId}/name`)
        .set('x-test-identity', 'staff').set('x-trovan-support-capability', capability)
        .send({ expectedName: 'Old name', name: 'Corrected name' }),
      await request(server).delete(`/api/staff/support-sessions/${supportId}`)
        .set('x-test-identity', 'staff'),
    ];
    for (const response of responses) {
      expect(response.status).toBeGreaterThanOrEqual(200);
      expect(response.status).toBeLessThan(300);
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('rejects an undocumented start request before it reaches the service', async () => {
    await request(app.getHttpServer()).post('/api/staff/support-sessions').set('x-test-identity', 'staff')
      .send({ organizationId: targetId, reason: 'brief' }).expect(400);
    expect(start).not.toHaveBeenCalled();
  });
});
