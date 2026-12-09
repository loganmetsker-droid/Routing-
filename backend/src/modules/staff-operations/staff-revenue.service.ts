import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { DataSource, EntityManager, LessThanOrEqual, Not } from 'typeorm';
import { AuditLog } from '../../common/audit/audit-log.entity';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { assertWorkosSessionAllowed } from '../auth/workos-revocation.util';
import { AppUser } from '../organizations/entities/app-user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { STAFF_INVOICE_COMPANY_LIMIT, SubscriptionsService } from '../subscriptions/subscriptions.service';
import { RecordPilotContractEventDto } from './dto/record-pilot-contract-event.dto';
import { RecordPilotEvaluationEventDto } from './dto/record-pilot-evaluation-event.dto';
import { PilotContractEvent } from './entities/pilot-contract-event.entity';
import { PilotEvaluationEvent } from './entities/pilot-evaluation-event.entity';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const EXPLICIT_TIMEZONE = /(Z|[+-]\d{2}:\d{2})$/;

const pilotTermProjection = (event: PilotContractEvent | null) => event ? {
  id: event.id, kind: event.kind, effectiveAt: event.effectiveAt.toISOString(),
  documentReference: event.documentReference, documentSha256: event.documentSha256,
  monthlyBaseCents: event.monthlyBaseCents, recurringDiscountCents: event.recurringDiscountCents,
} : null;

@Injectable()
export class StaffRevenueService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    @Optional() private readonly billing?: SubscriptionsService,
  ) {}

  private requireEnabled() {
    if (this.config.get<string>('TROVAN_REVENUE_TERMS_ENABLED') !== 'true') {
      throw new ServiceUnavailableException('Approved pilot order ledger is not enabled');
    }
  }

  private requireEvaluationsEnabled() {
    if (this.config.get<string>('TROVAN_APPROVED_EVALUATIONS_ENABLED') !== 'true') {
      throw new ServiceUnavailableException('Approved evaluation ledger is not enabled');
    }
  }

  private operatorOrganizationId() {
    const id = this.config.get<string>('TROVAN_OPERATOR_ORGANIZATION_ID')?.trim();
    if (!id || !isUUID(id)) throw new ForbiddenException('Trovan operator organization is unavailable');
    return id;
  }

  private correlationId(requestId?: string) {
    return typeof requestId === 'string' && SAFE_REQUEST_ID.test(requestId) ? requestId : randomUUID();
  }

  private async requireFinanceSession(manager: EntityManager, staffUserId: string, authSessionId: string) {
    if (!isUUID(staffUserId) || !isUUID(authSessionId)) throw new UnauthorizedException('Verified staff login required');
    const allowed = new Set((this.config.get<string>('TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS') || '')
      .split(',').map((id) => id.trim()).filter(Boolean));
    if (!allowed.size) throw new ForbiddenException('Finance approval is not configured');
    const user = await manager.getRepository(AppUser).findOne({
      where: { id: staffUserId }, lock: { mode: 'pessimistic_write' },
    });
    if (!user?.isActive || user.authProvider !== 'workos' || !user.externalId || !allowed.has(user.externalId)) {
      throw new ForbiddenException('Finance approver access required');
    }
    const session = await manager.getRepository(AuthSession).findOne({
      where: { id: authSessionId, userId: staffUserId }, lock: { mode: 'pessimistic_write' },
    });
    if (!session || session.revokedAt || session.authProvider !== 'workos' ||
      session.organizationId !== this.operatorOrganizationId()) {
      throw new UnauthorizedException('Staff login has expired');
    }
    await assertWorkosSessionAllowed(manager, session, user);
  }

  private async requireEvaluationSession(manager: EntityManager, staffUserId: string, authSessionId: string) {
    if (!isUUID(staffUserId) || !isUUID(authSessionId)) throw new UnauthorizedException('Verified staff login required');
    const allowed = new Set((this.config.get<string>('TROVAN_EVALUATION_APPROVER_WORKOS_USER_IDS') || '')
      .split(',').map((id) => id.trim()).filter(Boolean));
    if (!allowed.size) throw new ForbiddenException('Evaluation approval is not configured');
    const user = await manager.getRepository(AppUser).findOne({
      where: { id: staffUserId }, lock: { mode: 'pessimistic_write' },
    });
    if (!user?.isActive || user.authProvider !== 'workos' || !user.externalId || !allowed.has(user.externalId)) {
      throw new ForbiddenException('Evaluation approver access required');
    }
    const session = await manager.getRepository(AuthSession).findOne({
      where: { id: authSessionId, userId: staffUserId }, lock: { mode: 'pessimistic_write' },
    });
    if (!session || session.revokedAt || session.authProvider !== 'workos' ||
      session.organizationId !== this.operatorOrganizationId()) {
      throw new UnauthorizedException('Staff login has expired');
    }
    await assertWorkosSessionAllowed(manager, session, user);
  }

  async organizationEvaluation(organizationId: string, staffUserId: string, authSessionId: string,
    requestId?: string) {
    this.requireEvaluationsEnabled();
    if (!isUUID(organizationId) || organizationId === this.operatorOrganizationId()) {
      throw new BadRequestException('A customer organization is required');
    }
    return this.dataSource.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Customer organization not found');
      await this.requireEvaluationSession(manager, staffUserId, authSessionId);
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      const asOf = new Date(now);
      const events = manager.getRepository(PilotEvaluationEvent);
      const latest = await events.findOne({ where: { organizationId },
        order: { effectiveAt: 'DESC', recordedAt: 'DESC' } });
      const current = await events.createQueryBuilder('event')
        .where('event.organizationId = :organizationId', { organizationId })
        .andWhere('event.effectiveAt <= :asOf', { asOf })
        .orderBy('event.effectiveAt', 'DESC')
        .addOrderBy('event.recordedAt', 'DESC')
        .getOne();
      const state = current?.kind === 'ended' ? 'ended'
        : current?.kind === 'approved' ? current.scheduledEndAt && current.scheduledEndAt > asOf
          ? 'active' : 'expired'
          : latest?.kind === 'approved' ? 'scheduled' : 'none';
      await manager.getRepository(AuditLog).save({ organizationId,
        actorId: staffUserId, actorType: 'trovan_operator', entityType: 'pilot_evaluation_event',
        entityId: latest?.id ?? organizationId, action: 'pilot_evaluation.read_organization',
        source: 'staff_operations', newValue: { latestEventId: latest?.id ?? null,
          currentEventId: current?.id ?? null, state, actorSessionId: authSessionId,
          requestId: this.correlationId(requestId) },
      });
      return { organizationId, asOf: asOf.toISOString(), state,
        latest: latest ? { id: latest.id, kind: latest.kind,
          effectiveAt: latest.effectiveAt.toISOString(),
          scheduledEndAt: latest.scheduledEndAt?.toISOString() ?? null,
          approvalReference: latest.approvalReference, reason: latest.reason,
          recordedAt: latest.recordedAt.toISOString() } : null };
    });
  }

  async recordEvaluationEvent(organizationId: string, staffUserId: string, authSessionId: string,
    dto: RecordPilotEvaluationEventDto, requestId?: string) {
    this.requireEvaluationsEnabled();
    const reference = typeof dto?.approvalReference === 'string' ? dto.approvalReference.trim() : '';
    const reason = typeof dto?.reason === 'string' ? dto.reason.trim() : '';
    const start = new Date(dto?.effectiveAt);
    const scheduledEnd = dto?.scheduledEndAt === null ? null : new Date(dto?.scheduledEndAt);
    if (!isUUID(organizationId) || organizationId === this.operatorOrganizationId() ||
      !['approved', 'ended'].includes(dto?.kind) ||
      !EXPLICIT_TIMEZONE.test(dto?.effectiveAt || '') || !Number.isFinite(start.getTime()) ||
      (dto?.kind === 'approved' && (!EXPLICIT_TIMEZONE.test(dto?.scheduledEndAt || '') ||
        !scheduledEnd || !Number.isFinite(scheduledEnd.getTime()) || scheduledEnd <= start)) ||
      (dto?.kind === 'ended' && dto.scheduledEndAt !== null) ||
      reference.length < 3 || reference.length > 200 || /[\u0000-\u001f\u007f]/.test(reference) ||
      reason.length < 20 || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason) ||
      (dto.expectedPreviousEventId !== null && !isUUID(dto.expectedPreviousEventId))) {
      throw new BadRequestException('Valid approved evaluation dates, reference, reason and prior event are required');
    }
    return this.dataSource.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Customer organization not found');
      await this.requireEvaluationSession(manager, staffUserId, authSessionId);
      const events = manager.getRepository(PilotEvaluationEvent);
      const latest = await events.findOne({ where: { organizationId },
        order: { effectiveAt: 'DESC', recordedAt: 'DESC' } });
      if ((latest?.id ?? null) !== dto.expectedPreviousEventId ||
        (latest && start <= latest.effectiveAt) || (!latest && dto.kind === 'ended') ||
        (dto.kind === 'ended' && latest?.kind !== 'approved')) {
        throw new ConflictException('Evaluation changed; refresh the approval history');
      }
      const saved = await events.save({ organizationId, kind: dto.kind, effectiveAt: start,
        scheduledEndAt: scheduledEnd, approvalReference: reference, reason,
        approvedByUserId: staffUserId });
      await manager.getRepository(AuditLog).save({ organizationId,
        actorId: staffUserId, actorType: 'trovan_operator', entityType: 'pilot_evaluation_event',
        entityId: saved.id, action: 'pilot_evaluation.record', source: 'staff_operations',
        previousValue: { previousEventId: latest?.id ?? null },
        newValue: { kind: saved.kind, effectiveAt: saved.effectiveAt.toISOString(),
          scheduledEndAt: saved.scheduledEndAt?.toISOString() ?? null,
          approvalReference: saved.approvalReference, reason, actorSessionId: authSessionId,
          requestId: this.correlationId(requestId) },
      });
      return { id: saved.id, organizationId, kind: saved.kind,
        effectiveAt: saved.effectiveAt, scheduledEndAt: saved.scheduledEndAt,
        approvedByUserId: staffUserId };
    });
  }

  async organizationPilotTerms(organizationId: string, staffUserId: string, authSessionId: string,
    requestId?: string) {
    this.requireEnabled();
    if (!isUUID(organizationId) || organizationId === this.operatorOrganizationId()) {
      throw new BadRequestException('A customer organization is required');
    }
    return this.dataSource.transaction(async (manager) => {
      // Same lock order as recordEvent. Keep the snapshot and its audit in
      // one transaction so an amendment cannot split the two term reads.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      await this.requireFinanceSession(manager, staffUserId, authSessionId);
      if (!organization) throw new NotFoundException('Customer organization not found');
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      const asOf = new Date(now);
      const events = manager.getRepository(PilotContractEvent);
      const latest = await events.findOne({ where: { organizationId }, order: { effectiveAt: 'DESC' } });
      const effective = latest && latest.effectiveAt > asOf
        ? await events.findOne({ where: { organizationId, effectiveAt: LessThanOrEqual(asOf) },
          order: { effectiveAt: 'DESC' } })
        : latest;
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'pilot_contract_event', entityId: latest?.id ?? organizationId,
        action: 'pilot_contract.read_organization', source: 'staff_operations',
        newValue: { latestEventId: latest?.id ?? null, effectiveEventId: effective?.id ?? null,
          actorSessionId: authSessionId, requestId: this.correlationId(requestId) },
      });
      return { organizationId, asOf: asOf.toISOString(), currency: 'USD' as const,
        latest: pilotTermProjection(latest), effective: pilotTermProjection(effective) };
    });
  }

  async recordEvent(organizationId: string, staffUserId: string, authSessionId: string,
    dto: RecordPilotContractEventDto, requestId?: string) {
    this.requireEnabled();
    if (!isUUID(organizationId) || organizationId === this.operatorOrganizationId() ||
      !dto || !['contract', 'terminated'].includes(dto.kind) ||
      !EXPLICIT_TIMEZONE.test(dto.effectiveAt || '') || !Number.isFinite(Date.parse(dto.effectiveAt)) ||
      typeof dto.documentReference !== 'string' || dto.documentReference.trim().length < 3 ||
      dto.documentReference.trim().length > 200 || /[\u0000-\u001f\u007f]/.test(dto.documentReference) ||
      !/^[a-f0-9]{64}$/.test(dto.documentSha256 || '') ||
      !Number.isSafeInteger(dto.monthlyBaseCents) || !Number.isSafeInteger(dto.recurringDiscountCents) ||
      dto.monthlyBaseCents < 0 || dto.recurringDiscountCents < 0 ||
      dto.monthlyBaseCents > 2_147_483_647 || dto.recurringDiscountCents > 2_147_483_647 ||
      (dto.kind === 'contract' && (dto.monthlyBaseCents <= 0 ||
        dto.recurringDiscountCents >= dto.monthlyBaseCents)) ||
      (dto.kind === 'terminated' && (dto.monthlyBaseCents !== 0 || dto.recurringDiscountCents !== 0)) ||
      (dto.expectedPreviousEventId !== null && !isUUID(dto.expectedPreviousEventId))) {
      throw new BadRequestException('Valid signed USD pilot terms and prior event are required');
    }
    return this.dataSource.transaction(async (manager) => {
      // The organization lock serializes conflicting amendments and keeps an
      // event's immutable terms and its audit in one commit.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Customer organization not found');
      await this.requireFinanceSession(manager, staffUserId, authSessionId);
      const events = manager.getRepository(PilotContractEvent);
      const latest = await events.findOne({ where: { organizationId },
        order: { effectiveAt: 'DESC', recordedAt: 'DESC' } });
      if ((latest?.id ?? null) !== dto.expectedPreviousEventId ||
        (latest && new Date(dto.effectiveAt).getTime() <= latest.effectiveAt.getTime()) ||
        (!latest && dto.kind === 'terminated')) {
        throw new ConflictException('Pilot terms changed; refresh the signed-order history');
      }
      const saved = await events.save({ organizationId, kind: dto.kind,
        effectiveAt: new Date(dto.effectiveAt), documentReference: dto.documentReference.trim(),
        documentSha256: dto.documentSha256, monthlyBaseCents: dto.monthlyBaseCents,
        recurringDiscountCents: dto.recurringDiscountCents, approvedByUserId: staffUserId });
      await manager.getRepository(AuditLog).save({ organizationId,
        actorId: staffUserId, actorType: 'trovan_operator', entityType: 'pilot_contract_event',
        entityId: saved.id, action: 'pilot_contract.record_terms', source: 'staff_operations',
        previousValue: { previousEventId: latest?.id ?? null },
        newValue: { kind: saved.kind, effectiveAt: saved.effectiveAt.toISOString(),
          monthlyBaseCents: saved.monthlyBaseCents, recurringDiscountCents: saved.recurringDiscountCents,
          documentSha256: saved.documentSha256, actorSessionId: authSessionId,
          requestId: this.correlationId(requestId) },
      });
      return { id: saved.id, organizationId, kind: saved.kind,
        effectiveAt: saved.effectiveAt, monthlyBaseCents: saved.monthlyBaseCents,
        recurringDiscountCents: saved.recurringDiscountCents, approvedByUserId: staffUserId };
    });
  }

  async invoiceStatus(staffUserId: string, authSessionId: string, requestId?: string) {
    this.requireEnabled();
    const correlationId = this.correlationId(requestId);
    const input = await this.dataSource.transaction(async (manager) => {
      await this.requireFinanceSession(manager, staffUserId, authSessionId);
      if (this.config.get<string>('TROVAN_INVOICE_STATUS_ENABLED') !== 'true' || !this.billing) return null;
      const organizations = await manager.getRepository(Organization).find({
        select: ['id', 'name'], where: { id: Not(this.operatorOrganizationId()) },
        order: { id: 'ASC' }, take: STAFF_INVOICE_COMPANY_LIMIT + 1,
      });
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      const asOf = new Date(now);
      await manager.getRepository(AuditLog).save({
        organizationId: this.operatorOrganizationId(), actorId: staffUserId,
        actorType: 'trovan_operator', entityType: 'pilot_invoice_status', entityId: this.operatorOrganizationId(),
        action: 'pilot_invoice_status.read', source: 'staff_operations',
        newValue: { asOf: asOf.toISOString(), organizationIds: organizations.map((org) => org.id),
          actorSessionId: authSessionId, requestId: correlationId },
      });
      return { asOf, organizations };
    });
    if (!input || !this.billing) return { state: 'unavailable' as const, reason: 'invoice_status_disabled' };
    const result = await this.billing.getStaffInvoiceStatus(input.asOf, input.organizations.map((org) => org.id));
    // Do not hold staff identity locks across network calls or expose billing
    // evidence to a session revoked while Stripe was responding.
    await this.dataSource.transaction((manager) =>
      this.requireFinanceSession(manager, staffUserId, authSessionId));
    if (result.state === 'unavailable') return result;
    const names = new Map(input.organizations.map((org) => [org.id, org.name]));
    return { ...result, companies: result.companies.map((row) => ({
      ...row, organizationName: names.get(row.organizationId) ?? 'Unknown organization',
    })) };
  }

  async overview(staffUserId: string, authSessionId: string, requestId?: string) {
    this.requireEnabled();
    const snapshot = await this.dataSource.transaction(async (manager) => {
      await this.requireFinanceSession(manager, staffUserId, authSessionId);
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      const asOf = new Date(now);
      const latest = await manager.getRepository(PilotContractEvent).createQueryBuilder('event')
        .distinctOn(['event.organizationId'])
        .where('event.effectiveAt <= :asOf', { asOf })
        .andWhere('event.organizationId <> :operatorOrganizationId', {
          operatorOrganizationId: this.operatorOrganizationId(),
        })
        .orderBy('event.organizationId', 'ASC')
        .addOrderBy('event.effectiveAt', 'DESC')
        .getMany();
      let mrr = 0n;
      let contractedCustomers = 0;
      for (const term of latest) {
        if (term.kind !== 'contract') continue;
        contractedCustomers += 1;
        mrr += BigInt(term.monthlyBaseCents) - BigInt(term.recurringDiscountCents);
      }
      const firstContractsInWindow = await manager.getRepository(PilotContractEvent)
        .createQueryBuilder('event')
        .select('event.organizationId', 'organizationId')
        .where('event.kind = :kind', { kind: 'contract' })
        .andWhere('event.effectiveAt <= :asOf', { asOf })
        .andWhere('event.organizationId <> :operatorOrganizationId', {
          operatorOrganizationId: this.operatorOrganizationId(),
        })
        .groupBy('event.organizationId')
        .having('MIN(event.effectiveAt) >= :since', {
          since: new Date(asOf.getTime() - 30 * 86_400_000),
        })
        .getRawMany();
      let approvedEvaluations: { state: 'unavailable'; reason: string } |
        { state: 'available'; activeCount: number; newApproved30d: number } =
        { state: 'unavailable', reason: 'approved_evaluation_source_pending' };
      if (this.config.get<string>('TROVAN_APPROVED_EVALUATIONS_ENABLED') === 'true') {
        const evaluationEvents = manager.getRepository(PilotEvaluationEvent);
        const latestEvaluations = await evaluationEvents.createQueryBuilder('event')
          .distinctOn(['event.organizationId'])
          .where('event.effectiveAt <= :asOf', { asOf })
          .andWhere('event.organizationId <> :operatorOrganizationId', {
            operatorOrganizationId: this.operatorOrganizationId(),
          })
          .orderBy('event.organizationId', 'ASC')
          .addOrderBy('event.effectiveAt', 'DESC')
          .getMany();
        const firstApprovalsInWindow = await evaluationEvents.createQueryBuilder('event')
          .select('event.organizationId', 'organizationId')
          .where('event.kind = :kind', { kind: 'approved' })
          .andWhere('event.effectiveAt <= :asOf', { asOf })
          .andWhere('event.organizationId <> :operatorOrganizationId', {
            operatorOrganizationId: this.operatorOrganizationId(),
          })
          .groupBy('event.organizationId')
          .having('MIN(event.effectiveAt) >= :since', {
            since: new Date(asOf.getTime() - 30 * 86_400_000),
          })
          .getRawMany();
        approvedEvaluations = {
          state: 'available',
          activeCount: latestEvaluations.filter((event) => event.kind === 'approved' &&
            event.scheduledEndAt && event.scheduledEndAt > asOf).length,
          newApproved30d: firstApprovalsInWindow.length,
        };
      }
      if (mrr > BigInt(Number.MAX_SAFE_INTEGER) / 12n) {
        throw new ConflictException('Contracted run rate exceeds the supported display range');
      }
      await manager.getRepository(AuditLog).save({
        organizationId: this.operatorOrganizationId(), actorId: staffUserId,
        actorType: 'trovan_operator', entityType: 'pilot_contract_overview', entityId: this.operatorOrganizationId(),
        action: 'pilot_contract.read_overview', source: 'staff_operations',
        newValue: { asOf: asOf.toISOString(), requestId: this.correlationId(requestId) },
      });
      return {
        asOf: asOf.toISOString(), currency: 'USD', source: 'approved_signed_order_terms',
        contractedMrrCents: Number(mrr), contractedArrCents: Number(mrr * 12n),
        contractedCustomers, newContractedCustomers30d: firstContractsInWindow.length,
        approvedEvaluations,
      };
    });
    // Never hold the signed-order transaction or staff identity locks across a
    // network request. The second check denies a session revoked mid-refresh.
    const collectedRecurring = this.billing
      ? await this.billing.getStaffCollectedRecurring(new Date(snapshot.asOf), this.operatorOrganizationId())
      : { state: 'unavailable' as const, reason: 'collections_source_unavailable' };
    await this.dataSource.transaction((manager) =>
      this.requireFinanceSession(manager, staffUserId, authSessionId));
    return { ...snapshot, collectedRecurring };
  }
}
