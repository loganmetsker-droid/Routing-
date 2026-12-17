import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { vi } from 'vitest';
import { AuditLog } from '../../common/audit/audit-log.entity';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { WorkosRevocation } from '../auth/entities/workos-revocation.entity';
import { PublicTrackingLink } from '../dispatch/entities/public-tracking-link.entity';
import { Job } from '../jobs/entities/job.entity';
import { AppUser } from '../organizations/entities/app-user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { StaffOperationsService } from './staff-operations.service';

describe('staff service-access state transition', () => {
  function fixture(existing: { status: 'active' | 'suspended'; version: number } | null = null) {
    const organization = { id: 'customer-org', name: 'Customer' };
    const organizationFind = vi.fn(async () => organization);
    const accessFind = vi.fn(async () => existing);
    const accessSave = vi.fn(async (value) => value);
    const sessionUpdate = vi.fn(async () => ({ affected: 2 }));
    const linkUpdate = vi.fn(async () => ({ affected: 2 }));
    const jobUpdate = vi.fn(async () => ({ affected: 2 }));
    const auditSave = vi.fn(async (value) => value);
    const manager: any = { getRepository: (entity: unknown) => {
      if (entity === Organization) return { findOne: organizationFind };
      if (entity === OrganizationServiceAccess) return { findOne: accessFind, save: accessSave };
      if (entity === AuthSession) return { update: sessionUpdate };
      if (entity === PublicTrackingLink) return { update: linkUpdate };
      if (entity === Job) return { update: jobUpdate };
      if (entity === AuditLog) return { save: auditSave };
      throw new Error('Unexpected repository');
    } };
    const transaction = vi.fn(async (operation) => operation(manager));
    const service = new StaffOperationsService({ transaction } as any,
      { get: () => 'trovan-org' } as ConfigService);
    vi.spyOn(service as any, 'requireCurrentOperatorSession').mockResolvedValue(undefined);
    return { service, manager, transaction, organizationFind, accessSave, sessionUpdate, linkUpdate, jobUpdate, auditSave };
  }

  it('suspends, revokes sessions, and writes attributable audit in one transaction', async () => {
    const f = fixture();
    await expect(f.service.changeServiceAccess('customer-org', 'staff-user', 'staff-session', {
      status: 'suspended', reason: 'Contract access suspended', expectedVersion: 0,
    })).resolves.toMatchObject({ status: 'suspended', version: 1, unchanged: false });
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.organizationFind).toHaveBeenCalledWith(expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
    expect((f.service as any).requireCurrentOperatorSession)
      .toHaveBeenCalledWith(f.manager, 'staff-user', 'staff-session');
    expect(f.accessSave).toHaveBeenCalledWith(expect.objectContaining({ status: 'suspended', version: 1, changedByUserId: 'staff-user' }));
    expect(f.sessionUpdate).toHaveBeenCalledTimes(1);
    expect(f.jobUpdate).toHaveBeenCalledTimes(1);
    expect(f.jobUpdate).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'customer-org' }), {
      autoDispatchHeldAt: expect.any(Date),
    });
    expect(f.linkUpdate).toHaveBeenCalledWith({ organizationId: 'customer-org' }, {
      locationStoppedAt: expect.any(Date), stopReason: 'service_suspended',
    });
    expect(f.auditSave).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'staff-user', organizationId: 'customer-org', action: 'service.suspend',
      previousValue: { status: 'active', version: 0 },
      newValue: expect.objectContaining({ actorSessionId: 'staff-session' }),
    }));
  });

  it('reactivates without restoring revoked sessions and records its own audit event', async () => {
    const f = fixture({ status: 'suspended', version: 2 });
    await expect(f.service.changeServiceAccess('customer-org', 'staff-user', 'staff-session', {
      status: 'active', reason: 'Payment and owner approval confirmed', expectedVersion: 2,
    })).resolves.toMatchObject({ status: 'active', version: 3 });
    expect(f.sessionUpdate).not.toHaveBeenCalled();
    expect(f.jobUpdate).toHaveBeenCalledTimes(1);
    expect(f.linkUpdate).not.toHaveBeenCalled();
    expect(f.auditSave).toHaveBeenCalledWith(expect.objectContaining({ action: 'service.reactivate' }));
  });

  it('rejects stale versions, operator-org targets, and missing reasons without writes', async () => {
    const f = fixture({ status: 'active', version: 3 });
    await expect(f.service.changeServiceAccess('customer-org', 'staff-user', 'staff-session', {
      status: 'suspended', reason: 'Contract access suspended', expectedVersion: 2,
    })).rejects.toThrow('refresh and retry');
    await expect(f.service.changeServiceAccess('trovan-org', 'staff-user', 'staff-session', {
      status: 'suspended', reason: 'Contract access suspended', expectedVersion: 0,
    })).rejects.toThrow('customer organization');
    await expect(f.service.changeServiceAccess('customer-org', 'staff-user', 'staff-session', {
      status: 'suspended', reason: 'short', expectedVersion: 3,
    })).rejects.toThrow('reason');
    expect(f.accessSave).not.toHaveBeenCalled();
    expect(f.auditSave).not.toHaveBeenCalled();
  });

  it('never reports success when the durable audit write fails', async () => {
    const f = fixture();
    f.auditSave.mockRejectedValueOnce(new Error('audit write failed'));
    await expect(f.service.changeServiceAccess('customer-org', 'staff-user', 'staff-session', {
      status: 'suspended', reason: 'Contract access suspended', expectedVersion: 0,
    })).rejects.toThrow('audit write failed');
  });

  it('lists customer organizations separately from billing and omits the internal Trovan organization', async () => {
    const f = fixture();
    const organizations = [
      { id: 'customer-1', name: 'Customer One', slug: 'one' },
      { id: 'customer-2', name: 'Customer Two', slug: 'two' },
    ];
    const query: any = { where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(), take: vi.fn().mockReturnThis(),
      getMany: vi.fn(async () => organizations) };
    const accessFind = vi.fn(async () => [{ organizationId: 'customer-2', status: 'suspended', version: 2 }]);
    f.manager.getRepository = (entity: unknown) => entity === Organization ? { createQueryBuilder: () => query }
      : entity === OrganizationServiceAccess ? { find: accessFind }
        : entity === AuditLog ? { save: f.auditSave } : null;
    await expect(f.service.listOrganizations('staff-user', 'staff-session', undefined, 'read-list-test')).resolves.toMatchObject({ organizations: [
      { id: 'customer-1', serviceAccess: { status: 'active', version: 0 }, billing: { state: 'unknown', source: 'not_refreshed' } },
      { id: 'customer-2', serviceAccess: { status: 'suspended', version: 2 }, billing: { state: 'unknown', source: 'not_refreshed' } },
    ], nextCursor: null });
    expect(query.where).toHaveBeenCalledWith('organization.id <> :operatorOrganizationId', { operatorOrganizationId: 'trovan-org' });
    expect(f.auditSave).toHaveBeenCalledWith(expect.objectContaining({ action: 'staff.organization.list_read',
      actorId: 'staff-user', newValue: expect.objectContaining({ actorSessionId: 'staff-session',
        requestId: 'read-list-test', organizationIds: ['customer-1', 'customer-2'] }) }));
  });

  it('denies a staff list when its originating login is revoked before the organization read', async () => {
    const f = fixture();
    const getMany = vi.fn(async () => [{ id: 'customer-1', name: 'Customer', slug: 'customer' }]);
    const query: any = { where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(), take: vi.fn().mockReturnThis(), getMany };
    f.manager.getRepository = (entity: unknown) => entity === Organization
      ? { createQueryBuilder: () => query }
      : entity === OrganizationServiceAccess ? { find: async () => [] }
        : entity === AuditLog ? { save: f.auditSave } : null;
    (f.service as any).requireCurrentOperatorSession.mockRejectedValueOnce(new Error('Staff login has expired'));

    await expect(f.service.listOrganizations('staff-user', 'staff-session'))
      .rejects.toThrow('Staff login has expired');
    expect((f.service as any).requireCurrentOperatorSession)
      .toHaveBeenCalledWith(f.manager, 'staff-user', 'staff-session');
    expect(getMany).not.toHaveBeenCalled();
    expect(f.auditSave).not.toHaveBeenCalled();
  });

  it('gets detail with live billing evidence without changing service state', async () => {
    const f = fixture();
    (f.service as any).requireCurrentOperatorSession.mockRestore();
    const actorId = randomUUID();
    const actorSessionId = randomUUID();
    const externalId = `user_${randomUUID()}`;
    const billing = { getStaffBillingEvidence: vi.fn(async () => ({ state: 'paid', source: 'stripe_live', checkedAt: 'now' })) };
    (f.service as any).subscriptions = billing;
    (f.service as any).config = { get: (key: string) => key === 'TROVAN_OPERATOR_ORGANIZATION_ID'
      ? 'trovan-org' : key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? externalId : undefined };
    f.manager.getRepository = (entity: unknown) => entity === Organization
      ? { findOne: async () => ({ id: 'customer-org', name: 'Customer' }) }
      : entity === OrganizationServiceAccess
        ? { findOne: async () => ({ organizationId: 'customer-org', status: 'suspended', version: 1 }) }
        : entity === AuditLog ? { save: f.auditSave }
          : entity === AppUser ? { findOne: async () => ({ id: actorId, isActive: true, authProvider: 'workos', externalId }) }
            : entity === AuthSession ? { findOne: async () => ({ id: actorSessionId, userId: actorId,
              organizationId: 'trovan-org', authProvider: 'workos', providerSessionId: 'session-active', revokedAt: null }) }
              : entity === WorkosRevocation ? { findOne: async () => null } : null;
    await expect(f.service.getOrganizationDetail('customer-org', actorId, actorSessionId, 'read-detail-test')).resolves.toMatchObject({
      id: 'customer-org', serviceAccess: { status: 'suspended', version: 1 },
      billing: { state: 'paid', source: 'stripe_live' },
    });
    expect(billing.getStaffBillingEvidence).toHaveBeenCalledWith('customer-org');
    expect(f.auditSave).toHaveBeenCalledWith(expect.objectContaining({ action: 'staff.organization.detail_read',
      actorId, organizationId: 'customer-org', newValue: expect.objectContaining({
        actorSessionId, requestId: 'read-detail-test', billingEvidenceRequested: true }) }));
    expect(f.accessSave).not.toHaveBeenCalled();
  });

  it('denies selected-company billing when the exact staff session is revoked during the provider refresh', async () => {
    const f = fixture();
    (f.service as any).requireCurrentOperatorSession.mockRestore();
    const actorId = randomUUID();
    const actorSessionId = randomUUID();
    const externalId = `user_${randomUUID()}`;
    const session = { id: actorSessionId, userId: actorId, organizationId: 'trovan-org',
      authProvider: 'workos', providerSessionId: 'session-active', revokedAt: null as Date | null };
    let startProvider!: () => void;
    let finishProvider!: () => void;
    const providerStarted = new Promise<void>((resolve) => { startProvider = resolve; });
    const providerFinished = new Promise<void>((resolve) => { finishProvider = resolve; });
    const getStaffBillingEvidence = vi.fn(async () => {
      startProvider();
      await providerFinished;
      return { state: 'paid', source: 'stripe_live' };
    });
    (f.service as any).subscriptions = { getStaffBillingEvidence };
    (f.service as any).config = { get: (key: string) => key === 'TROVAN_OPERATOR_ORGANIZATION_ID'
      ? 'trovan-org' : key === 'TROVAN_OPERATOR_WORKOS_USER_IDS' ? externalId : undefined };
    f.manager.getRepository = (entity: unknown) => entity === Organization
      ? { findOne: async () => ({ id: 'customer-org', name: 'Customer' }) }
      : entity === OrganizationServiceAccess ? { findOne: async () => null }
        : entity === AuditLog ? { save: f.auditSave }
          : entity === AppUser ? { findOne: async () => ({ id: actorId, isActive: true, authProvider: 'workos', externalId }) }
            : entity === AuthSession ? { findOne: async () => session }
              : entity === WorkosRevocation ? { findOne: async () => null } : null;

    const pending = f.service.getOrganizationDetail('customer-org', actorId, actorSessionId);
    await providerStarted;
    session.revokedAt = new Date();
    finishProvider();
    await expect(pending).rejects.toThrow('Staff login has expired');
    expect(getStaffBillingEvidence).toHaveBeenCalledTimes(1);
    expect(f.auditSave).toHaveBeenCalledWith(expect.objectContaining({ action: 'staff.organization.detail_read' }));
  });

  it('fails closed when a staff list or detail read cannot be audited', async () => {
    const f = fixture();
    const query: any = { where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(), take: vi.fn().mockReturnThis(),
      getMany: vi.fn(async () => [{ id: 'customer-1', name: 'Customer', slug: 'customer' }]) };
    f.manager.getRepository = (entity: unknown) => entity === Organization
      ? { createQueryBuilder: () => query, findOne: async () => ({ id: 'customer-org', name: 'Customer' }) }
      : entity === OrganizationServiceAccess ? { find: async () => [], findOne: async () => null }
        : entity === AuditLog ? { save: f.auditSave } : null;
    (f.service as any).subscriptions = { getStaffBillingEvidence: vi.fn(async () => ({ state: 'unknown' })) };
    f.auditSave.mockRejectedValue(new Error('audit unavailable'));
    await expect(f.service.listOrganizations('staff-user', 'staff-session')).rejects.toThrow('audit unavailable');
    await expect(f.service.getOrganizationDetail('customer-org', 'staff-user', 'staff-session'))
      .rejects.toThrow('audit unavailable');
    expect((f.service as any).subscriptions.getStaffBillingEvidence).not.toHaveBeenCalled();
  });
});
