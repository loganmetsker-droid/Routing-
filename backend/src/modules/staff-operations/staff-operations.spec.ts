import { CanActivate, ExecutionContext, INestApplication, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { vi } from 'vitest';
import { AppUser } from '../organizations/entities/app-user.entity';
import { PlatformOperatorGuard } from '../marketing-leads/platform-operator.guard';
import { StaffOperationsController } from './staff-operations.controller';
import { StaffOperationsService } from './staff-operations.service';

@Injectable()
class SyntheticSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const identity = req.headers['x-test-identity'];
    if (identity === 'owner') req.user = { userId: 'customer-owner', organizationId: 'customer-org' };
    if (identity === 'staff') req.user = { userId: 'staff-user', sessionId: 'staff-session', organizationId: 'trovan-org', authProvider: 'workos', authAudience: 'staff' };
    req.requestId = 'staff-read-http-test';
    return true;
  }
}

describe('staff service-access API boundary', () => {
  const customerOrgId = '5ceab5ad-f9de-495b-8628-e605df379348';
  let app: INestApplication;
  const changeServiceAccess = vi.fn(async () => ({ status: 'suspended', version: 1 }));
  const listOrganizations = vi.fn(async () => ({ organizations: [], nextCursor: null }));
  const getOrganizationDetail = vi.fn(async () => ({ id: customerOrgId, billing: { state: 'unknown' } }));
  const findOne = vi.fn(async () => ({ id: 'staff-user', isActive: true, authProvider: 'workos', externalId: 'staff-workos' }));

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [StaffOperationsController],
      providers: [
        PlatformOperatorGuard,
        { provide: APP_GUARD, useClass: SyntheticSessionGuard },
        { provide: getRepositoryToken(AppUser), useValue: { findOne } },
        { provide: ConfigService, useValue: { get: (key: string) => ({
          TROVAN_OPERATOR_ORGANIZATION_ID: 'trovan-org',
          TROVAN_OPERATOR_WORKOS_USER_IDS: 'staff-workos',
        })[key] } },
        { provide: StaffOperationsService, useValue: { changeServiceAccess, listOrganizations, getOrganizationDetail } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.init();
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { changeServiceAccess.mockClear(); listOrganizations.mockClear(); getOrganizationDetail.mockClear(); findOne.mockClear(); });

  it('denies anonymous and customer owner sessions before the service is called', async () => {
    const path = `/api/staff/organizations/${customerOrgId}/service-access`;
    await request(app.getHttpServer()).patch(path).send({ status: 'suspended', reason: 'Customer requested pause', expectedVersion: 0 }).expect(401);
    await request(app.getHttpServer()).patch(path).set('x-test-identity', 'owner').send({ status: 'suspended', reason: 'Customer requested pause', expectedVersion: 0 }).expect(403);
    expect(changeServiceAccess).not.toHaveBeenCalled();
  });

  it('passes approved staff identity, target, reason, and version', async () => {
    await request(app.getHttpServer()).patch(`/api/staff/organizations/${customerOrgId}/service-access`)
      .set('x-test-identity', 'staff')
      .send({ status: 'suspended', reason: 'Customer requested pause', expectedVersion: 0 })
      .expect('Cache-Control', 'no-store')
      .expect(200, { status: 'suspended', version: 1 });
    expect(changeServiceAccess).toHaveBeenCalledWith(customerOrgId, 'staff-user', 'staff-session', {
      status: 'suspended', reason: 'Customer requested pause', expectedVersion: 0,
    });
  });

  it('keeps the company-wide organization list and detail hidden from customer owners', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/staff/organizations').set('x-test-identity', 'owner').expect(403);
    await request(server).get(`/api/staff/organizations/${customerOrgId}`).set('x-test-identity', 'owner').expect(403);
    expect(listOrganizations).not.toHaveBeenCalled();
    expect(getOrganizationDetail).not.toHaveBeenCalled();
    await request(server).get('/api/staff/organizations').set('x-test-identity', 'staff')
      .expect('Cache-Control', 'no-store').expect(200);
    await request(server).get(`/api/staff/organizations/${customerOrgId}`).set('x-test-identity', 'staff')
      .expect('Cache-Control', 'no-store').expect(200);
    expect(listOrganizations).toHaveBeenCalledWith('staff-user', 'staff-session', undefined, 'staff-read-http-test');
    expect(getOrganizationDetail).toHaveBeenCalledWith(customerOrgId, 'staff-user', 'staff-session', 'staff-read-http-test');
  });
});
