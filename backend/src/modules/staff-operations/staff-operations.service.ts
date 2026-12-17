import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { In } from 'typeorm';
import { isUUID } from 'class-validator';
import { AuditLog } from '../../common/audit/audit-log.entity';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { assertWorkosSessionAllowed } from '../auth/workos-revocation.util';
import { PublicTrackingLink } from '../dispatch/entities/public-tracking-link.entity';
import { Job, JobStatus } from '../jobs/entities/job.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { AppUser } from '../organizations/entities/app-user.entity';
import { OrganizationServiceAccess, OrganizationServiceStatus } from '../organizations/entities/organization-service-access.entity';
import { ChangeServiceAccessDto } from './dto/change-service-access.dto';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

@Injectable()
export class StaffOperationsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  private operatorOrganizationId() {
    const id = this.config.get<string>('TROVAN_OPERATOR_ORGANIZATION_ID')?.trim();
    if (!id) throw new BadRequestException('Trovan operator organization is not configured');
    return id;
  }

  private serviceAccess(record?: OrganizationServiceAccess | null) {
    return {
      status: record?.status ?? 'active',
      version: record?.version ?? 0,
      reason: record?.reason ?? null,
      changedAt: record?.changedAt ?? null,
      changedByUserId: record?.changedByUserId ?? null,
    };
  }

  private correlationId(requestId?: string) {
    return typeof requestId === 'string' && SAFE_REQUEST_ID.test(requestId) ? requestId : randomUUID();
  }

  private requireReadActor(actorId: string, actorSessionId: string) {
    if (!actorId || !actorSessionId) throw new UnauthorizedException('Verified staff login required');
  }

  private async requireCurrentOperatorSession(manager: EntityManager, actorId: string, actorSessionId: string) {
    if (!isUUID(actorId) || !isUUID(actorSessionId)) {
      throw new UnauthorizedException('Verified staff login required');
    }
    const allowedWorkosIds = new Set(
      (this.config.get<string>('TROVAN_OPERATOR_WORKOS_USER_IDS') || '')
        .split(',').map((id) => id.trim()).filter(Boolean),
    );
    if (!allowedWorkosIds.size) throw new ForbiddenException('Trovan operator access required');
    const user = await manager.getRepository(AppUser).findOne({
      where: { id: actorId }, lock: { mode: 'pessimistic_write' },
    });
    if (!user?.isActive || user.authProvider !== 'workos' || !user.externalId ||
      !allowedWorkosIds.has(user.externalId)) {
      throw new ForbiddenException('Trovan operator access required');
    }
    const session = await manager.getRepository(AuthSession).findOne({
      where: { id: actorSessionId, userId: actorId }, lock: { mode: 'pessimistic_write' },
    });
    if (!session || session.revokedAt || session.authProvider !== 'workos' ||
      session.organizationId !== this.operatorOrganizationId()) {
      throw new UnauthorizedException('Staff login has expired');
    }
    await assertWorkosSessionAllowed(manager, session, user);
  }

  async listOrganizations(actorId: string, actorSessionId: string, after?: string, requestId?: string) {
    this.requireReadActor(actorId, actorSessionId);
    if (after && !isUUID(after)) throw new BadRequestException('Invalid organization cursor');
    return this.dataSource.transaction(async (manager) => {
      // A request admitted before offboarding must not read a fresh customer
      // page after its exact staff login is revoked. Hold the identity locks
      // through the read and its durable audit commit.
      await this.requireCurrentOperatorSession(manager, actorId, actorSessionId);
      const query = manager.getRepository(Organization)
        .createQueryBuilder('organization')
        .where('organization.id <> :operatorOrganizationId', { operatorOrganizationId: this.operatorOrganizationId() });
      if (after) query.andWhere('organization.id > :after', { after });
      const rows = await query.orderBy('organization.id', 'ASC').take(51).getMany();
      const page = rows.slice(0, 50);
      const serviceRecords = page.length
        ? await manager.getRepository(OrganizationServiceAccess).find({
            where: { organizationId: In(page.map((organization) => organization.id)) },
          })
        : [];
      const byId = new Map(serviceRecords.map((record) => [record.organizationId, record]));
      const nextCursor = rows.length > 50 ? page[page.length - 1].id : null;
      await manager.getRepository(AuditLog).save({
        organizationId: null,
        actorId,
        actorType: 'trovan_operator',
        entityType: 'organization',
        entityId: 'staff:organizations:list',
        action: 'staff.organization.list_read',
        source: 'staff_operations',
        newValue: { organizationIds: page.map((organization) => organization.id),
          after: after ?? null, nextCursor, actorSessionId, requestId: this.correlationId(requestId) },
      });
      return {
        organizations: page.map((organization) => ({
          id: organization.id,
          name: organization.name,
          slug: organization.slug,
          serviceAccess: this.serviceAccess(byId.get(organization.id)),
          billing: { state: 'unknown', source: 'not_refreshed', checkedAt: null },
        })),
        nextCursor,
      };
    });
  }

  async getOrganizationDetail(organizationId: string, actorId: string, actorSessionId: string, requestId?: string) {
    this.requireReadActor(actorId, actorSessionId);
    if (organizationId === this.operatorOrganizationId()) throw new NotFoundException('Organization not found');
    // Commit attribution before requesting Stripe evidence. If billing fails,
    // the durable record still identifies who attempted the customer read.
    const detail = await this.dataSource.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({ where: { id: organizationId } });
      if (!organization) throw new NotFoundException('Organization not found');
      const access = await manager.getRepository(OrganizationServiceAccess).findOne({ where: { organizationId } });
      await manager.getRepository(AuditLog).save({
        organizationId,
        actorId,
        actorType: 'trovan_operator',
        entityType: 'organization',
        entityId: organizationId,
        action: 'staff.organization.detail_read',
        source: 'staff_operations',
        newValue: { actorSessionId, requestId: this.correlationId(requestId), billingEvidenceRequested: true },
      });
      return { id: organization.id, name: organization.name, slug: organization.slug,
        serviceAccess: this.serviceAccess(access) };
    });
    const billing = await this.subscriptions.getStaffBillingEvidence(organizationId);
    // The provider call is outside the read-audit transaction. Check the exact
    // originating login again so revocation during a slow Stripe refresh wins.
    await this.dataSource.transaction((manager) =>
      this.requireCurrentOperatorSession(manager, actorId, actorSessionId));
    return { ...detail, billing };
  }

  async changeServiceAccess(organizationId: string, actorId: string, actorSessionId: string,
    dto: ChangeServiceAccessDto) {
    const operatorOrganizationId = this.operatorOrganizationId();
    if (!organizationId || organizationId === operatorOrganizationId) {
      throw new BadRequestException('A customer organization is required');
    }
    if (!actorId || !actorSessionId || !dto || !['active', 'suspended'].includes(dto.status) ||
      !Number.isSafeInteger(dto.expectedVersion) || dto.expectedVersion < 0 ||
      typeof dto.reason !== 'string' || dto.reason.trim().length < 10 || dto.reason.trim().length > 500) {
      throw new BadRequestException('A valid status, version, and reason are required');
    }

    return this.dataSource.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Organization not found');

      // Keep the customer lock ahead of staff identity locks, matching support
      // operations. A revocation committed while this request waited for the
      // customer lock must deny the write; a later revocation waits for this
      // transaction to commit or roll back.
      await this.requireCurrentOperatorSession(manager, actorId, actorSessionId);

      const accessRepo = manager.getRepository(OrganizationServiceAccess);
      const existing = await accessRepo.findOne({ where: { organizationId } });
      const previousStatus: OrganizationServiceStatus = existing?.status ?? 'active';
      const version = existing?.version ?? 0;
      if (version !== dto.expectedVersion) throw new ConflictException('Service state changed; refresh and retry');
      if (previousStatus === dto.status) {
        return { organizationId, organizationName: organization.name, status: previousStatus, version,
          reason: existing?.reason ?? null, changedAt: existing?.changedAt ?? null, unchanged: true };
      }

      const changedAt = new Date();
      const reason = dto.reason.trim();
      await accessRepo.save({ organizationId, status: dto.status, version: version + 1,
        reason, changedByUserId: actorId, changedAt });
      // Hold the queue at both edges. Jobs created while service was suspended
      // are also held when reactivation commits; only a new explicit dispatch
      // may pick up this preserved work.
      await manager.getRepository(Job).update(
        { organizationId, status: In([JobStatus.PENDING, JobStatus.UNSCHEDULED]),
          assignedRouteId: IsNull(), autoDispatchHeldAt: IsNull() },
        { autoDispatchHeldAt: changedAt },
      );
      if (dto.status === 'suspended') {
        await manager.getRepository(AuthSession).update(
          { organizationId, revokedAt: IsNull() }, { revokedAt: changedAt },
        );
        // Include already-frozen links: a completed/revoked link must not regain
        // customer summary access after this organization is reactivated.
        await manager.getRepository(PublicTrackingLink).update(
          { organizationId }, { locationStoppedAt: changedAt, stopReason: 'service_suspended' },
        );
      }
      // State, session/link revocation, and attribution must commit or roll back together.
      await manager.getRepository(AuditLog).save({
        organizationId,
        actorId,
        actorType: 'trovan_operator',
        entityType: 'organization_service_access',
        entityId: organizationId,
        action: dto.status === 'suspended' ? 'service.suspend' : 'service.reactivate',
        source: 'staff_operations',
        previousValue: { status: previousStatus, version },
        newValue: { status: dto.status, version: version + 1, reason, actorSessionId },
      });
      return { organizationId, organizationName: organization.name, status: dto.status,
        version: version + 1, reason, changedAt, unchanged: false };
    });
  }
}
