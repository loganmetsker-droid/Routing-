import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { isEmail, isUUID } from 'class-validator';
import { DataSource, EntityManager, In, IsNull, MoreThan } from 'typeorm';
import { AuditLog } from '../../common/audit/audit-log.entity';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { assertWorkosSessionAllowed } from '../auth/workos-revocation.util';
import { Customer } from '../customers/entities/customer.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Route } from '../dispatch/entities/route.entity';
import { RouteRunStop } from '../dispatch/entities/route-run-stop.entity';
import { RouteVersion } from '../dispatch/entities/route-version.entity';
import { DispatchService } from '../dispatch/dispatch.service';
import { DispatchException } from '../dispatch/entities/dispatch-exception.entity';
import { exceptionTransitionEventType, transitionDispatchException } from '../dispatch/exception-lifecycle';
import { Job, JobStatus } from '../jobs/entities/job.entity';
import { AppUser } from '../organizations/entities/app-user.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { PlatformService } from '../platform/platform.service';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { RenameSupportCustomerDto } from './dto/rename-support-customer.dto';
import { AcknowledgeSupportExceptionDto } from './dto/acknowledge-support-exception.dto';
import { CorrectSupportCustomerContactDto } from './dto/correct-support-customer-contact.dto';
import { RenameSupportJobDto } from './dto/rename-support-job.dto';
import { AssignSupportRouteDriverDto } from './dto/assign-support-route-driver.dto';
import { StartSupportSessionDto } from './dto/start-support-session.dto';
import { StaffSupportSession } from './entities/staff-support-session.entity';

const SUPPORT_SESSION_LIFETIME_MS = 15 * 60 * 1000;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SUPPORT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SUPPORT_JOB_READ_LIMIT = 50;
const SUPPORT_CUSTOMER_READ_LIMIT = 50;
const SUPPORT_ROUTE_READ_LIMIT = 50;
const SUPPORT_EXCEPTION_READ_LIMIT = 50;
const SUPPORT_DRIVER_READ_LIMIT = 50;
const SUPPORT_VEHICLE_READ_LIMIT = 50;
const SUPPORT_ACTIVITY_READ_LIMIT = 50;
const SUPPORT_ROUTE_JOB_READ_LIMIT = 100;
const SUPPORT_ROUTE_STOP_READ_LIMIT = 200;
const SUPPORT_ROUTE_STOP_STATUSES = new Set([
  'PENDING', 'DISPATCHED', 'ARRIVED', 'SERVICED', 'FAILED', 'RESCHEDULED', 'SKIPPED',
]);
const SUPPORT_LIST_CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
const SUPPORT_EXCEPTION_CODES = new Set([
  'STOP_FAILED', 'STOP_RESCHEDULED', 'COMPLETION_LOCATION_VARIANCE',
]);
const SUPPORT_ACTIVITY_ACTIONS = [
  'support_session.start', 'support_session.read_organization_profile',
  'support_session.read_recent_jobs', 'support_session.read_recent_customers',
  'support_session.read_customer_contact', 'support_session.read_recent_routes',
  'support_session.read_unresolved_exceptions', 'support_session.read_recent_drivers',
  'support_session.read_recent_vehicles', 'support_session.read_route_detail',
  'support_customer.correct_contact',
  'support_customer.rename', 'support_job.correct_customer_name',
  'support_route.assign_initial_driver', 'support_exception.acknowledge',
] as const;

function parseSupportListCursor(after?: string): { updatedAt: Date; id: string } | null {
  if (after === undefined) return null;
  if (!SUPPORT_LIST_CURSOR_PATTERN.test(after)) throw new BadRequestException('Invalid support list cursor');
  try {
    const decoded = Buffer.from(after, 'base64url');
    if (decoded.toString('base64url') !== after) throw new Error('Non-canonical cursor');
    const value = JSON.parse(decoded.toString('utf8')) as Record<string, unknown>;
    if (!value || Object.keys(value).sort().join(',') !== 'id,updatedAt' ||
      typeof value.updatedAt !== 'string' || typeof value.id !== 'string' || !isUUID(value.id)) {
      throw new Error('Malformed cursor');
    }
    const updatedAt = new Date(value.updatedAt);
    if (!Number.isFinite(updatedAt.getTime()) || updatedAt.toISOString() !== value.updatedAt) {
      throw new Error('Malformed cursor time');
    }
    return { updatedAt, id: value.id };
  } catch {
    throw new BadRequestException('Invalid support list cursor');
  }
}

function supportListPage<T extends { id: string; updatedAt: Date }>(rows: T[], limit: number) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { page, nextCursor: rows.length > limit && last ?
    Buffer.from(JSON.stringify({ updatedAt: last.updatedAt.toISOString(), id: last.id }))
      .toString('base64url') : null };
}

function hashCapability(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function isStoredContact(value: unknown, maxLength: number): value is string | null {
  return value === null || (typeof value === 'string' && value.length > 0 &&
    value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value));
}

function maskedEmail(value: string | null) {
  if (!value) return null;
  const domain = value.lastIndexOf('@');
  return domain > 0 ? `***${value.slice(domain)}` : '[present]';
}

function maskedPhone(value: string | null) {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  return digits ? `***${digits.slice(-2)}` : '[present]';
}

@Injectable()
export class StaffSupportSessionsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly platform: PlatformService,
    private readonly dispatch: DispatchService,
  ) {}

  private operatorOrganizationId(): string {
    const id = this.config.get<string>('TROVAN_OPERATOR_ORGANIZATION_ID')?.trim();
    if (!id || !isUUID(id)) throw new ForbiddenException('Trovan operator access is unavailable');
    return id;
  }

  private assertSupportReadsEnabled(): void {
    if (this.config.get<string>('TROVAN_SUPPORT_READS_ENABLED') !== 'true') {
      throw new ForbiddenException('Support access is disabled');
    }
  }

  private async assertCurrentStaffSession(manager: EntityManager, staffUserId: string, staffAuthSessionId: string) {
    if (!isUUID(staffUserId) || !isUUID(staffAuthSessionId)) {
      throw new UnauthorizedException('A verified staff session is required');
    }
    const user = await manager.getRepository(AppUser).findOne({
      where: { id: staffUserId }, lock: { mode: 'pessimistic_write' },
    });
    const approvedIds = new Set((this.config.get<string>('TROVAN_OPERATOR_WORKOS_USER_IDS') || '')
      .split(',').map((id) => id.trim()).filter(Boolean));
    if (!user?.isActive || user.authProvider !== 'workos' ||
      !user.externalId || !approvedIds.has(user.externalId)) {
      throw new ForbiddenException('Trovan operator access required');
    }
    const authSession = await manager.getRepository(AuthSession).findOne({
      where: { id: staffAuthSessionId, userId: staffUserId }, lock: { mode: 'pessimistic_write' },
    });
    if (!authSession || authSession.revokedAt || authSession.authProvider !== 'workos' ||
      authSession.organizationId !== this.operatorOrganizationId()) {
      throw new UnauthorizedException('Staff session has expired');
    }
    await assertWorkosSessionAllowed(manager, authSession, user);
  }

  private response(record: StaffSupportSession) {
    return {
      id: record.id,
      staffUserId: record.staffUserId,
      targetOrganizationId: record.targetOrganizationId,
      reason: record.reason,
      ticketReference: record.ticketReference,
      serviceAccessVersion: record.serviceAccessVersion,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      revokedAt: record.revokedAt,
      revokedByUserId: record.revokedByUserId,
      // This metadata alone is not a tenant token or full workspace access.
      workspaceAccessEnabled: false,
    };
  }

  private correlationId(requestId?: string) {
    return typeof requestId === 'string' && SAFE_REQUEST_ID.test(requestId) ? requestId : randomUUID();
  }

  async start(staffUserId: string, staffAuthSessionId: string, dto: StartSupportSessionDto, requestId?: string) {
    this.assertSupportReadsEnabled();
    const operatorOrganizationId = this.operatorOrganizationId();
    const reason = typeof dto?.reason === 'string' ? dto.reason.trim() : '';
    const ticketReference = dto?.ticketReference === undefined ? null :
      typeof dto.ticketReference === 'string' ? dto.ticketReference.trim() || null : undefined;
    if (!isUUID(dto?.organizationId) || dto.organizationId === operatorOrganizationId ||
      reason.length < 10 || reason.length > 500 || ticketReference === undefined ||
      (ticketReference !== null && ticketReference.length > 128)) {
      throw new BadRequestException('A customer organization and documented support reason are required');
    }

    return this.dataSource.transaction(async (manager) => {
      // This lock serializes a new record with a concurrent manual suspension.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: dto.organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Organization not found');
      await this.assertCurrentStaffSession(manager, staffUserId, staffAuthSessionId);
      const access = await manager.getRepository(OrganizationServiceAccess).findOne({
        where: { organizationId: organization.id },
      });
      if (access?.status === 'suspended') throw new ConflictException('Customer service is suspended');

      const [{ now: createdAt }] = await manager.query('SELECT clock_timestamp() AS now');
      const capabilityToken = randomBytes(32).toString('base64url');
      const record = await manager.getRepository(StaffSupportSession).save({
        staffUserId, staffAuthSessionId, targetOrganizationId: organization.id,
        reason, ticketReference, serviceAccessVersion: access?.version ?? 0,
        capabilityHash: hashCapability(capabilityToken),
        createdAt, expiresAt: new Date(createdAt.getTime() + SUPPORT_SESSION_LIFETIME_MS),
      });
      // A missing audit row must roll back the support-session record.
      await manager.getRepository(AuditLog).save({
        organizationId: organization.id,
        actorId: staffUserId,
        actorType: 'trovan_operator',
        entityType: 'staff_support_session',
        entityId: record.id,
        action: 'support_session.start',
        source: 'staff_operations',
        newValue: { targetOrganizationId: organization.id,
          serviceAccessVersion: record.serviceAccessVersion, expiresAt: record.expiresAt.toISOString(),
          requestId: this.correlationId(requestId) },
      });
      // The bearer secret is returned only on creation; the database keeps its hash.
      return { ...this.response(record), capabilityToken };
    });
  }

  private async authorizeSupportAccess(
    manager: EntityManager, sessionId: string, organizationId: string,
    staffUserId: string, staffAuthSessionId: string, capabilityToken: string,
  ) {
    this.assertSupportReadsEnabled();
    if (!isUUID(sessionId) || !isUUID(organizationId) ||
      organizationId === this.operatorOrganizationId() || !SUPPORT_TOKEN_PATTERN.test(capabilityToken || '')) {
      throw new ForbiddenException('Support capability is unavailable');
    }
    // Hold the organization lock through each data operation and its audit
    // commit so suspension cannot commit between validation and response.
    const organization = await manager.getRepository(Organization).findOne({
      where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
    });
    if (!organization) throw new NotFoundException('Organization not found');
    await this.assertCurrentStaffSession(manager, staffUserId, staffAuthSessionId);
    const support = await manager.getRepository(StaffSupportSession).findOne({
      where: { id: sessionId }, lock: { mode: 'pessimistic_write' },
    });
    if (!support || support.targetOrganizationId !== organizationId ||
      support.staffUserId !== staffUserId || support.staffAuthSessionId !== staffAuthSessionId ||
      !/^[a-f0-9]{64}$/.test(support.capabilityHash || '') ||
      !timingSafeEqual(Buffer.from(support.capabilityHash, 'hex'),
        Buffer.from(hashCapability(capabilityToken), 'hex'))) {
      throw new ForbiddenException('Support capability is unavailable');
    }
    const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
    if (support.revokedAt || support.expiresAt.getTime() <= new Date(now).getTime()) {
      throw new ForbiddenException('Support capability has expired');
    }
    const access = await manager.getRepository(OrganizationServiceAccess).findOne({
      where: { organizationId },
    });
    if (access?.status === 'suspended' || (access?.version ?? 0) !== support.serviceAccessVersion) {
      throw new ForbiddenException('Customer service state changed');
    }
    return { organization, support };
  }

  async readActivity(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string, after?: string,
  ) {
    const cursor = parseSupportListCursor(after);
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      // The full before/after values stay in the durable audit store. The
      // support UI receives only a bounded activity summary for this session.
      const query = manager.getRepository(AuditLog).createQueryBuilder('log')
        .select(['log.id', 'log.action', 'log.entityType', 'log.entityId',
          'log.actorId', 'log.createdAt'])
        .where('log.organizationId = :organizationId', { organizationId })
        .andWhere('log.actorId = :staffUserId', { staffUserId })
        .andWhere('log.actorType = :actorType', { actorType: 'trovan_operator' })
        .andWhere('log.source = :source', { source: 'staff_operations' })
        .andWhere('log.action IN (:...actions)', { actions: SUPPORT_ACTIVITY_ACTIONS })
        .andWhere(`((log.entityType = 'staff_support_session' AND log.entityId = :sessionId)
          OR (log.new_value ->> 'supportSessionId') = :sessionId)`, { sessionId: support.id })
        .orderBy("date_trunc('milliseconds', log.created_at)", 'DESC')
        .addOrderBy('log.id', 'DESC')
        .take(SUPPORT_ACTIVITY_READ_LIMIT + 1);
      if (cursor) query.andWhere(`(date_trunc('milliseconds', log.created_at) < :cursorTime
        OR (date_trunc('milliseconds', log.created_at) = :cursorTime AND log.id < :cursorId))`,
        { cursorTime: cursor.updatedAt, cursorId: cursor.id });
      const { page, nextCursor } = supportListPage((await query.getMany()).map((log) => ({
        id: log.id, actorId: log.actorId, action: log.action,
        entityType: log.entityType, entityId: log.entityId,
        createdAt: log.createdAt, updatedAt: log.createdAt,
      })), SUPPORT_ACTIVITY_READ_LIMIT);
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_activity', source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          resultCount: page.length, continued: Boolean(cursor) },
      });
      return { activity: page.map((entry) => ({ id: entry.id, actorId: entry.actorId,
        action: entry.action, entityType: entry.entityType, entityId: entry.entityId,
        createdAt: entry.createdAt })),
        supportSession: { id: support.id, expiresAt: support.expiresAt },
        limit: SUPPORT_ACTIVITY_READ_LIMIT, nextCursor };
    });
  }

  async readOrganizationProfile(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const { organization, support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      await manager.getRepository(AuditLog).save({
        organizationId,
        actorId: staffUserId,
        actorType: 'trovan_operator',
        entityType: 'staff_support_session',
        entityId: support.id,
        action: 'support_session.read_organization_profile',
        source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId },
      });
      return {
        organization: { id: organization.id, name: organization.name, slug: organization.slug,
          serviceTimezone: organization.serviceTimezone },
        supportSession: { id: support.id, expiresAt: support.expiresAt },
      };
    });
  }

  async readRecentJobs(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string, after?: string,
  ) {
    const cursor = parseSupportListCursor(after);
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      // This is an explicit support read surface, not a customer-role job API.
      // Select and return only operational summary fields; never load access
      // codes, contact details, notes, billing fields, or file references.
      const query = manager.getRepository(Job).createQueryBuilder('job')
        .select(['job.id', 'job.customerName', 'job.status', 'job.priority',
          'job.timeWindowStart', 'job.timeWindowEnd', 'job.assignedRouteId',
          'job.revision', 'job.updatedAt'])
        .where('job.organizationId = :organizationId', { organizationId })
        .andWhere('job.archivedAt IS NULL')
        // PostgreSQL stores microseconds while JavaScript Date/cursors retain
        // milliseconds. Sort and seek on the same precision to avoid silently
        // skipping rows whose timestamps fall within the cursor millisecond.
        .orderBy("date_trunc('milliseconds', job.updated_at)", 'DESC').addOrderBy('job.id', 'DESC')
        .take(SUPPORT_JOB_READ_LIMIT + 1);
      if (cursor) query.andWhere("(date_trunc('milliseconds', job.updated_at) < :cursorTime OR (date_trunc('milliseconds', job.updated_at) = :cursorTime AND job.id < :cursorId))",
        { cursorTime: cursor.updatedAt, cursorId: cursor.id });
      const { page: jobs, nextCursor } = supportListPage(await query.getMany(), SUPPORT_JOB_READ_LIMIT);
      await manager.getRepository(AuditLog).save({
        organizationId,
        actorId: staffUserId,
        actorType: 'trovan_operator',
        entityType: 'staff_support_session',
        entityId: support.id,
        action: 'support_session.read_recent_jobs',
        source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          resultCount: jobs.length, continued: Boolean(cursor) },
      });
      return { jobs: jobs.map((job) => ({ id: job.id, customerName: job.customerName,
        status: job.status, priority: job.priority, timeWindowStart: job.timeWindowStart,
        timeWindowEnd: job.timeWindowEnd, assignedRouteId: job.assignedRouteId,
        revision: job.revision, updatedAt: job.updatedAt })),
      supportSession: { id: support.id, expiresAt: support.expiresAt },
      limit: SUPPORT_JOB_READ_LIMIT, nextCursor };
    });
  }

  async readRecentCustomers(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string, after?: string,
  ) {
    const cursor = parseSupportListCursor(after);
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const query = manager.getRepository(Customer).createQueryBuilder('customer')
        .select(['customer.id', 'customer.name', 'customer.updatedAt'])
        .where('customer.organizationId = :organizationId', { organizationId })
        .orderBy("date_trunc('milliseconds', customer.updated_at)", 'DESC').addOrderBy('customer.id', 'DESC')
        .take(SUPPORT_CUSTOMER_READ_LIMIT + 1);
      if (cursor) query.andWhere("(date_trunc('milliseconds', customer.updated_at) < :cursorTime OR (date_trunc('milliseconds', customer.updated_at) = :cursorTime AND customer.id < :cursorId))",
        { cursorTime: cursor.updatedAt, cursorId: cursor.id });
      const { page: customers, nextCursor } = supportListPage(await query.getMany(), SUPPORT_CUSTOMER_READ_LIMIT);
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_recent_customers', source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          resultCount: customers.length, continued: Boolean(cursor) },
      });
      return { customers: customers.map((customer) => ({ id: customer.id, name: customer.name,
        updatedAt: customer.updatedAt })),
      supportSession: { id: support.id, expiresAt: support.expiresAt },
      limit: SUPPORT_CUSTOMER_READ_LIMIT, nextCursor };
    });
  }

  async readCustomerContact(
    sessionId: string, organizationId: string, customerId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string,
  ) {
    if (!isUUID(customerId)) throw new BadRequestException('Invalid customer');
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const customer = await manager.getRepository(Customer).findOne({
        where: { id: customerId, organizationId },
        select: { id: true, name: true, email: true, phone: true, updatedAt: true },
      });
      if (!customer) throw new NotFoundException('Customer not found');
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_customer_contact', source: 'staff_operations',
        newValue: { customerId, targetOrganizationId: organizationId,
          requestId: this.correlationId(requestId) },
      });
      return { customer: { id: customer.id, name: customer.name,
        email: customer.email ?? null, phone: customer.phone ?? null,
        updatedAt: customer.updatedAt },
      supportSession: { id: support.id, expiresAt: support.expiresAt } };
    });
  }

  async correctCustomerContact(
    sessionId: string, organizationId: string, customerId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, dto: CorrectSupportCustomerContactDto,
    requestId?: string,
  ) {
    if (this.config.get<string>('TROVAN_SUPPORT_WRITES_ENABLED') !== 'true') {
      throw new ForbiddenException('Support writes are disabled');
    }
    if (!isUUID(customerId) || !dto ||
      !isStoredContact(dto.expectedEmail, 100) || !isStoredContact(dto.expectedPhone, 20) ||
      !isStoredContact(dto.email, 100) || !isStoredContact(dto.phone, 20) ||
      (dto.email !== null && !isEmail(dto.email))) {
      throw new BadRequestException('Valid prior and proposed customer contact values are required');
    }
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const customers = manager.getRepository(Customer);
      const customer = await customers.findOne({ where: { id: customerId, organizationId },
        lock: { mode: 'pessimistic_write' } });
      if (!customer) throw new NotFoundException('Customer not found');
      const beforeEmail = customer.email ?? null;
      const beforePhone = customer.phone ?? null;
      if (beforeEmail !== dto.expectedEmail || beforePhone !== dto.expectedPhone ||
        (beforeEmail === dto.email && beforePhone === dto.phone)) {
        throw new ConflictException('Customer contact changed or is already correct; refresh before saving');
      }
      const changedFields = [beforeEmail !== dto.email ? 'email' : null,
        beforePhone !== dto.phone ? 'phone' : null].filter(Boolean);
      const update = await customers.update({ id: customerId, organizationId },
        { email: dto.email, phone: dto.phone });
      if (update.affected !== 1) throw new ConflictException('Customer changed before saving');
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      if (support.expiresAt.getTime() <= new Date(now).getTime()) {
        throw new ForbiddenException('Support capability has expired');
      }
      const saved = await customers.findOneOrFail({ where: { id: customerId, organizationId },
        select: { id: true, name: true, email: true, phone: true, updatedAt: true } });
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'customer', entityId: customerId,
        action: 'support_customer.correct_contact', source: 'staff_operations',
        previousValue: { email: maskedEmail(beforeEmail), phone: maskedPhone(beforePhone) },
        newValue: { email: maskedEmail(dto.email), phone: maskedPhone(dto.phone),
          changedFields, supportSessionId: support.id, targetOrganizationId: organizationId,
          requestId: this.correlationId(requestId) },
      });
      return { customer: { id: saved.id, name: saved.name,
        email: saved.email ?? null, phone: saved.phone ?? null, updatedAt: saved.updatedAt },
      supportSession: { id: support.id, expiresAt: support.expiresAt } };
    });
  }

  async readRecentRoutes(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string, after?: string,
  ) {
    const cursor = parseSupportListCursor(after);
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      // Operational identifiers/status only. A customer route's payload can
      // contain addresses, access instructions and raw optimizer diagnostics.
      const query = manager.getRepository(Route).createQueryBuilder('route')
        .select(['route.id', 'route.status', 'route.workflowStatus', 'route.vehicleId',
          'route.driverId', 'route.jobCount', 'route.plannedStart', 'route.actualStart',
          'route.updatedAt'])
        .where('route.organizationId = :organizationId', { organizationId })
        .orderBy("date_trunc('milliseconds', route.updated_at)", 'DESC').addOrderBy('route.id', 'DESC')
        .take(SUPPORT_ROUTE_READ_LIMIT + 1);
      if (cursor) query.andWhere("(date_trunc('milliseconds', route.updated_at) < :cursorTime OR (date_trunc('milliseconds', route.updated_at) = :cursorTime AND route.id < :cursorId))",
        { cursorTime: cursor.updatedAt, cursorId: cursor.id });
      const { page: routes, nextCursor } = supportListPage(await query.getMany(), SUPPORT_ROUTE_READ_LIMIT);
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_recent_routes', source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          resultCount: routes.length, continued: Boolean(cursor) },
      });
      return { routes: routes.map((route) => ({ id: route.id, status: route.status,
        workflowStatus: route.workflowStatus, vehicleId: route.vehicleId,
        driverId: route.driverId, jobCount: route.jobCount,
        plannedStart: route.plannedStart, actualStart: route.actualStart,
        updatedAt: route.updatedAt })),
      supportSession: { id: support.id, expiresAt: support.expiresAt },
      limit: SUPPORT_ROUTE_READ_LIMIT, nextCursor };
    });
  }

  async readUnresolvedExceptions(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string, after?: string,
  ) {
    const cursor = parseSupportListCursor(after);
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      // Exception message/details and arbitrary codes may contain customer-entered
      // instructions. Expose only fixed operational classifications to support.
      const query = manager.getRepository(DispatchException).createQueryBuilder('exception')
        .select(['exception.id', 'exception.routeId', 'exception.code', 'exception.status',
          'exception.revision', 'exception.createdAt', 'exception.updatedAt'])
        .where('exception.organizationId = :organizationId', { organizationId })
        .andWhere('exception.status IN (:...statuses)', { statuses: ['OPEN', 'ACKNOWLEDGED'] })
        .orderBy("date_trunc('milliseconds', exception.updated_at)", 'DESC')
        .addOrderBy('exception.id', 'DESC')
        .take(SUPPORT_EXCEPTION_READ_LIMIT + 1);
      if (cursor) query.andWhere("(date_trunc('milliseconds', exception.updated_at) < :cursorTime OR (date_trunc('milliseconds', exception.updated_at) = :cursorTime AND exception.id < :cursorId))",
        { cursorTime: cursor.updatedAt, cursorId: cursor.id });
      const { page: exceptions, nextCursor } = supportListPage(await query.getMany(), SUPPORT_EXCEPTION_READ_LIMIT);
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_unresolved_exceptions', source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          resultCount: exceptions.length, continued: Boolean(cursor) },
      });
      return { exceptions: exceptions.map((exception) => ({ id: exception.id,
        routeId: exception.routeId ?? null,
        code: SUPPORT_EXCEPTION_CODES.has(exception.code) ? exception.code : 'OTHER',
        status: exception.status, revision: exception.revision,
        createdAt: exception.createdAt, updatedAt: exception.updatedAt })),
      supportSession: { id: support.id, expiresAt: support.expiresAt },
      limit: SUPPORT_EXCEPTION_READ_LIMIT, nextCursor };
    });
  }

  async acknowledgeException(
    sessionId: string, organizationId: string, exceptionId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, dto: AcknowledgeSupportExceptionDto,
    requestId?: string,
  ) {
    if (this.config.get<string>('TROVAN_SUPPORT_WRITES_ENABLED') !== 'true') {
      throw new ForbiddenException('Support writes are disabled');
    }
    if (!isUUID(exceptionId) || !Number.isSafeInteger(dto?.expectedRevision) || dto.expectedRevision < 1) {
      throw new BadRequestException('A valid exception revision is required');
    }
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const visible = await manager.getRepository(DispatchException).findOne({
        where: { id: exceptionId, organizationId },
        select: { id: true, routeId: true },
      });
      if (!visible?.routeId) throw new NotFoundException('Exception not found');
      const route = await manager.getRepository(Route).findOne({
        where: { id: visible.routeId, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!route) throw new NotFoundException('Exception not found');
      const changed = await transitionDispatchException(manager, { exceptionId, organizationId,
        routeId: route.id, actorUserId: staffUserId, status: 'ACKNOWLEDGED',
        expectedRevision: dto.expectedRevision, requireOpen: true });
      const safeException = { id: changed.id, routeId: route.id,
        code: SUPPORT_EXCEPTION_CODES.has(changed.code) ? changed.code : 'OTHER',
        status: changed.status, revision: changed.revision,
        createdAt: changed.createdAt, updatedAt: changed.updatedAt };
      // Stage only bounded operational fields. Raw exception messages/details
      // may contain customer addresses, instructions or secrets.
      await this.platform.dispatchWebhookEvent({ organizationId,
        eventType: exceptionTransitionEventType('ACKNOWLEDGED'),
        payload: { exception: safeException, status: 'ACKNOWLEDGED' } }, manager);
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      if (support.expiresAt.getTime() <= new Date(now).getTime()) {
        throw new ForbiddenException('Support capability has expired');
      }
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'dispatch_exception', entityId: exceptionId,
        action: 'support_exception.acknowledge', source: 'staff_operations',
        previousValue: { status: 'OPEN', revision: dto.expectedRevision },
        newValue: { status: 'ACKNOWLEDGED', revision: changed.revision,
          supportSessionId: support.id, targetOrganizationId: organizationId,
          requestId: this.correlationId(requestId) },
      });
      return { exception: safeException,
        supportSession: { id: support.id, expiresAt: support.expiresAt } };
    });
  }

  async readRecentDrivers(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string, after?: string,
  ) {
    const cursor = parseSupportListCursor(after);
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const query = manager.getRepository(Driver).createQueryBuilder('driver')
        .select(['driver.id', 'driver.firstName', 'driver.lastName', 'driver.employmentStatus',
          'driver.status', 'driver.currentVehicleId', 'driver.updatedAt'])
        .where('driver.organizationId = :organizationId', { organizationId })
        .andWhere('driver.deletedAt IS NULL')
        .orderBy("date_trunc('milliseconds', driver.updated_at)", 'DESC').addOrderBy('driver.id', 'DESC')
        .take(SUPPORT_DRIVER_READ_LIMIT + 1);
      if (cursor) query.andWhere("(date_trunc('milliseconds', driver.updated_at) < :cursorTime OR (date_trunc('milliseconds', driver.updated_at) = :cursorTime AND driver.id < :cursorId))",
        { cursorTime: cursor.updatedAt, cursorId: cursor.id });
      const { page: drivers, nextCursor } = supportListPage(await query.getMany(), SUPPORT_DRIVER_READ_LIMIT);
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_recent_drivers', source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          resultCount: drivers.length, continued: Boolean(cursor) },
      });
      return { drivers: drivers.map((driver) => ({ id: driver.id, firstName: driver.firstName,
        lastName: driver.lastName, employmentStatus: driver.employmentStatus,
        status: driver.status, currentVehicleId: driver.currentVehicleId ?? null,
        updatedAt: driver.updatedAt })),
      supportSession: { id: support.id, expiresAt: support.expiresAt },
      limit: SUPPORT_DRIVER_READ_LIMIT, nextCursor };
    });
  }

  async readRecentVehicles(
    sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string, after?: string,
  ) {
    const cursor = parseSupportListCursor(after);
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const query = manager.getRepository(Vehicle).createQueryBuilder('vehicle')
        .select(['vehicle.id', 'vehicle.make', 'vehicle.model', 'vehicle.year',
          'vehicle.vehicleType', 'vehicle.status', 'vehicle.updatedAt'])
        .where('vehicle.organizationId = :organizationId', { organizationId })
        .andWhere('vehicle.deletedAt IS NULL')
        .orderBy("date_trunc('milliseconds', vehicle.updated_at)", 'DESC').addOrderBy('vehicle.id', 'DESC')
        .take(SUPPORT_VEHICLE_READ_LIMIT + 1);
      if (cursor) query.andWhere("(date_trunc('milliseconds', vehicle.updated_at) < :cursorTime OR (date_trunc('milliseconds', vehicle.updated_at) = :cursorTime AND vehicle.id < :cursorId))",
        { cursorTime: cursor.updatedAt, cursorId: cursor.id });
      const { page: vehicles, nextCursor } = supportListPage(await query.getMany(), SUPPORT_VEHICLE_READ_LIMIT);
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_recent_vehicles', source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          resultCount: vehicles.length, continued: Boolean(cursor) },
      });
      return { vehicles: vehicles.map((vehicle) => ({ id: vehicle.id, make: vehicle.make,
        model: vehicle.model, year: vehicle.year, vehicleType: vehicle.vehicleType,
        status: vehicle.status, updatedAt: vehicle.updatedAt })),
      supportSession: { id: support.id, expiresAt: support.expiresAt },
      limit: SUPPORT_VEHICLE_READ_LIMIT, nextCursor };
    });
  }

  async readRouteDetail(
    sessionId: string, organizationId: string, routeId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, requestId?: string,
  ) {
    if (!isUUID(routeId)) throw new BadRequestException('Invalid route');
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const route = await manager.getRepository(Route).findOne({
        where: { id: routeId, organizationId },
        select: { id: true, jobIds: true, jobCount: true, status: true, workflowStatus: true,
          vehicleId: true, driverId: true, plannedStart: true, actualStart: true,
          dispatchedAt: true, completedAt: true, updatedAt: true },
      });
      if (!route) throw new NotFoundException('Route not found');
      // The route's JSON job IDs are not an authorization boundary. Every job
      // must independently belong to the target tenant before it is returned.
      const jobIds = Array.isArray(route.jobIds) ?
        [...new Set(route.jobIds.filter((id) => typeof id === 'string' && isUUID(id)))] : [];
      const selectedIds = jobIds.slice(0, SUPPORT_ROUTE_JOB_READ_LIMIT);
      const ownedJobs = selectedIds.length ? await manager.getRepository(Job).find({
        where: { id: In(selectedIds), organizationId, archivedAt: IsNull() },
        select: { id: true, customerName: true, status: true, priority: true,
          pickupAddress: true, deliveryAddress: true, timeWindowStart: true,
          timeWindowEnd: true, assignedRouteId: true, updatedAt: true },
      }) : [];
      const byId = new Map(ownedJobs.map((job) => [job.id, job]));
      const jobs = selectedIds.map((id) => byId.get(id)).filter((job): job is Job => Boolean(job));
      // The route JSON and stop's route ID alone are not tenant authority.
      // Include only stops bound to this tenant and to an independently owned,
      // visible job. Never select notes, location or proof payloads.
      const stopRows = jobs.length ? await manager.getRepository(RouteRunStop)
        .createQueryBuilder('stop')
        .select(['stop.id', 'stop.jobId', 'stop.stopSequence', 'stop.status',
          'stop.plannedArrival', 'stop.actualArrival', 'stop.actualDeparture', 'stop.proofRequired'])
        .where('stop.routeId = :routeId', { routeId })
        .andWhere('stop.organizationId = :organizationId', { organizationId })
        .andWhere('stop.jobId IN (:...ownedJobIds)', { ownedJobIds: jobs.map((job) => job.id) })
        .orderBy('stop.stopSequence', 'ASC').addOrderBy('stop.id', 'ASC')
        .take(SUPPORT_ROUTE_STOP_READ_LIMIT + 1).getMany() : [];
      if (stopRows.some((stop) => !SUPPORT_ROUTE_STOP_STATUSES.has(stop.status))) {
        throw new ConflictException('Route stop status requires operator review');
      }
      const stops = stopRows.slice(0, SUPPORT_ROUTE_STOP_READ_LIMIT);
      const stopsTruncated = stopRows.length > SUPPORT_ROUTE_STOP_READ_LIMIT;
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'staff_support_session', entityId: support.id,
        action: 'support_session.read_route_detail', source: 'staff_operations',
        newValue: { requestId: this.correlationId(requestId), targetOrganizationId: organizationId,
          routeId, resultCount: jobs.length, truncated: jobIds.length > selectedIds.length,
          stopResultCount: stops.length, stopsTruncated },
      });
      return {
        route: { id: route.id, jobCount: route.jobCount, status: route.status,
          workflowStatus: route.workflowStatus, vehicleId: route.vehicleId,
          driverId: route.driverId, plannedStart: route.plannedStart,
          actualStart: route.actualStart, dispatchedAt: route.dispatchedAt,
          completedAt: route.completedAt, updatedAt: route.updatedAt },
        jobs: jobs.map((job) => ({ id: job.id, customerName: job.customerName,
          status: job.status, priority: job.priority, pickupAddress: job.pickupAddress,
          deliveryAddress: job.deliveryAddress, timeWindowStart: job.timeWindowStart,
          timeWindowEnd: job.timeWindowEnd, assignedRouteId: job.assignedRouteId,
          updatedAt: job.updatedAt })),
        stops: stops.map((stop) => ({ sequence: stop.stopSequence, jobId: stop.jobId,
          status: stop.status, plannedArrival: stop.plannedArrival ?? null,
          actualArrival: stop.actualArrival ?? null, actualDeparture: stop.actualDeparture ?? null,
          proofRequired: stop.proofRequired })),
        stopLimit: SUPPORT_ROUTE_STOP_READ_LIMIT, stopsTruncated,
        limit: SUPPORT_ROUTE_JOB_READ_LIMIT, truncated: jobIds.length > selectedIds.length,
        supportSession: { id: support.id, expiresAt: support.expiresAt },
      };
    });
  }

  async assignInitialRouteDriver(
    sessionId: string, organizationId: string, routeId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, dto: AssignSupportRouteDriverDto,
    requestId?: string,
  ) {
    if (this.config.get<string>('TROVAN_SUPPORT_WRITES_ENABLED') !== 'true') {
      throw new ForbiddenException('Support writes are disabled');
    }
    const expectedUpdatedAt = dto?.expectedUpdatedAt;
    if (!isUUID(routeId) || !isUUID(dto?.driverId) ||
      typeof expectedUpdatedAt !== 'string' ||
      !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
      new Date(expectedUpdatedAt).toISOString() !== expectedUpdatedAt) {
      throw new BadRequestException('A driver and exact route update time are required');
    }
    const result = await this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      // Read the before state under the same row lock used by the dispatch
      // mutation. Do not rely on the route JSON or a client-provided tenant.
      const before = await manager.getRepository(Route).findOne({
        where: { id: routeId, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!before) throw new NotFoundException('Route not found');
      const jobIds = Array.isArray(before.jobIds) ? before.jobIds : [];
      if (jobIds.length > SUPPORT_ROUTE_JOB_READ_LIMIT) {
        throw new ConflictException('Route has too many jobs for a support assignment; use dispatch');
      }
      const beforeEffects = await this.assignmentAuditEffects(
        manager, organizationId, routeId, dto.driverId, before.vehicleId, jobIds, true);
      const previous = { driverId: before.driverId || null, vehicleId: before.vehicleId || null,
        status: before.status, workflowStatus: before.workflowStatus,
        updatedAt: before.updatedAt.toISOString(), effects: beforeEffects };
      const assigned = await this.dispatch.assignDriverWithHeldOrganizationLock(
        manager, organizationId, routeId, dto.driverId,
        { userId: staffUserId, organizationId },
        { expectedUpdatedAt, requireInitialAssignment: true },
      );
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      if (support.expiresAt.getTime() <= new Date(now).getTime()) {
        throw new ForbiddenException('Support capability has expired');
      }
      const next = { driverId: assigned.driverId || null, vehicleId: assigned.vehicleId || null,
        status: assigned.status, workflowStatus: assigned.workflowStatus,
        updatedAt: assigned.updatedAt.toISOString() };
      const afterEffects = await this.assignmentAuditEffects(
        manager, organizationId, routeId, dto.driverId, assigned.vehicleId, jobIds, false);
      const createdRouteVersions = await manager.getRepository(RouteVersion).find({
        where: { routeId, organizationId,
          versionNumber: MoreThan(beforeEffects.latestRouteVersion?.versionNumber || 0) },
        select: { id: true, versionNumber: true, status: true },
        order: { versionNumber: 'ASC' },
      });
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'route', entityId: routeId, action: 'support_route.assign_initial_driver',
        source: 'staff_operations', previousValue: previous,
        newValue: { ...next, effects: { ...afterEffects,
          createdRouteVersions: createdRouteVersions.map(({ id, versionNumber, status }) =>
            ({ id, versionNumber, status })) }, supportSessionId: support.id,
          targetOrganizationId: organizationId, requestId: this.correlationId(requestId) },
      });
      return { assigned, response: {
        route: { id: assigned.id, ...next },
        supportSession: { id: support.id, expiresAt: support.expiresAt },
      } };
    });
    this.dispatch.notifyDriverAssignmentCommitted(result.assigned);
    return result.response;
  }

  private async assignmentAuditEffects(
    manager: EntityManager, organizationId: string, routeId: string, driverId: string,
    vehicleId: string | null | undefined, jobIds: string[], lock: boolean,
  ) {
    const lockOption = lock ? { lock: { mode: 'pessimistic_write' as const } } : {};
    const driver = await manager.getRepository(Driver).findOne({
      where: { id: driverId, organizationId },
      select: { id: true, status: true, currentVehicleId: true }, ...lockOption,
    });
    if (!driver) throw new NotFoundException('Driver not found');
    const vehicle = vehicleId ? await manager.getRepository(Vehicle).findOne({
      where: { id: vehicleId, organizationId },
      select: { id: true, status: true }, ...lockOption,
    }) : null;
    if (vehicleId && !vehicle) throw new NotFoundException('Vehicle not found');
    const uniqueJobIds = [...new Set(jobIds)];
    const jobs = uniqueJobIds.length ? await manager.getRepository(Job).find({
      where: { id: In(uniqueJobIds), organizationId },
      select: { id: true, status: true, assignedRouteId: true },
      order: { id: 'ASC' }, ...lockOption,
    }) : [];
    if (jobs.length !== jobIds.length) {
      throw new ConflictException('Route jobs changed; refresh before assigning a driver');
    }
    const latestVersion = await manager.getRepository(RouteVersion).findOne({
      where: { routeId, organizationId },
      select: { id: true, versionNumber: true, status: true },
      order: { versionNumber: 'DESC' },
    });
    return {
      driver: { id: driver.id, status: driver.status,
        currentVehicleId: driver.currentVehicleId || null },
      vehicle: vehicle ? { id: vehicle.id, status: vehicle.status } : null,
      jobs: jobs.map(({ id, status, assignedRouteId }) =>
        ({ id, status, assignedRouteId: assignedRouteId || null })),
      latestRouteVersion: latestVersion ? {
        id: latestVersion.id, versionNumber: latestVersion.versionNumber,
        status: latestVersion.status,
      } : null,
    };
  }

  async renameCustomer(
    sessionId: string, organizationId: string, customerId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, dto: RenameSupportCustomerDto,
    requestId?: string,
  ) {
    if (this.config.get<string>('TROVAN_SUPPORT_WRITES_ENABLED') !== 'true') {
      throw new ForbiddenException('Support writes are disabled');
    }
    const expectedName = typeof dto?.expectedName === 'string' ? dto.expectedName : '';
    const name = typeof dto?.name === 'string' ? dto.name.trim() : '';
    if (!isUUID(customerId) || !expectedName || expectedName.length > 200 ||
      !name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new BadRequestException('A valid customer name correction is required');
    }
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const customers = manager.getRepository(Customer);
      const customer = await customers.findOne({
        where: { id: customerId, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!customer) throw new NotFoundException('Customer not found');
      if (customer.name !== expectedName || customer.name === name) {
        throw new ConflictException('Customer name changed or is already correct; refresh before saving');
      }
      const previousName = customer.name;
      const update = await customers.update({ id: customerId, organizationId }, { name });
      if (update.affected !== 1) throw new ConflictException('Customer changed before saving');
      // A capability that expires while the write is in flight must not commit.
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      if (support.expiresAt.getTime() <= new Date(now).getTime()) {
        throw new ForbiddenException('Support capability has expired');
      }
      const saved = await customers.findOneOrFail({ where: { id: customerId, organizationId } });
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'customer', entityId: customerId,
        action: 'support_customer.rename', source: 'staff_operations',
        previousValue: { name: previousName },
        newValue: { name, supportSessionId: support.id, targetOrganizationId: organizationId,
          requestId: this.correlationId(requestId) },
      });
      return { customer: { id: saved.id, name: saved.name, updatedAt: saved.updatedAt },
        supportSession: { id: support.id, expiresAt: support.expiresAt } };
    });
  }

  async renameJobCustomer(
    sessionId: string, organizationId: string, jobId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string, dto: RenameSupportJobDto,
    requestId?: string,
  ) {
    if (this.config.get<string>('TROVAN_SUPPORT_WRITES_ENABLED') !== 'true') {
      throw new ForbiddenException('Support writes are disabled');
    }
    const expectedCustomerName = typeof dto?.expectedCustomerName === 'string' ? dto.expectedCustomerName : '';
    const customerName = typeof dto?.customerName === 'string' ? dto.customerName.trim() : '';
    const expectedRevision = dto?.expectedRevision;
    if (!isUUID(jobId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
      !expectedCustomerName || expectedCustomerName.length > 200 ||
      !customerName || customerName.length > 200 || /[\u0000-\u001f\u007f]/.test(customerName)) {
      throw new BadRequestException('A valid unstarted job label correction is required');
    }
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId,
        organizationId, staffUserId, staffAuthSessionId, capabilityToken);
      const jobs = manager.getRepository(Job);
      const job = await jobs.findOne({ where: { id: jobId, organizationId, archivedAt: IsNull() },
        lock: { mode: 'pessimistic_write' } });
      if (!job) throw new NotFoundException('Job not found');
      if (![JobStatus.PENDING, JobStatus.UNSCHEDULED].includes(job.status) || job.assignedRouteId ||
        job.revision !== expectedRevision || job.customerName !== expectedCustomerName ||
        job.customerName === customerName) {
        throw new ConflictException('Job changed or is no longer unstarted and unassigned; refresh before saving');
      }
      const update = await jobs.update({ id: jobId, organizationId, revision: expectedRevision,
        status: In([JobStatus.PENDING, JobStatus.UNSCHEDULED]), assignedRouteId: IsNull(),
        archivedAt: IsNull(), deletedAt: IsNull() }, { customerName });
      if (update.affected !== 1) throw new ConflictException('Job changed before saving');
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
      if (support.expiresAt.getTime() <= new Date(now).getTime()) {
        throw new ForbiddenException('Support capability has expired');
      }
      const saved = await jobs.findOneOrFail({ where: { id: jobId, organizationId } });
      await manager.getRepository(AuditLog).save({
        organizationId, actorId: staffUserId, actorType: 'trovan_operator',
        entityType: 'job', entityId: jobId, action: 'support_job.correct_customer_name',
        source: 'staff_operations',
        previousValue: { customerName: job.customerName, revision: expectedRevision },
        newValue: { customerName, revision: saved.revision, supportSessionId: support.id,
          targetOrganizationId: organizationId, requestId: this.correlationId(requestId) },
      });
      return { job: { id: saved.id, customerName: saved.customerName,
        status: saved.status, revision: saved.revision, updatedAt: saved.updatedAt },
        supportSession: { id: support.id, expiresAt: support.expiresAt } };
    });
  }

  async checkAvailability(sessionId: string, organizationId: string, staffUserId: string,
    staffAuthSessionId: string, capabilityToken: string) {
    // Check the same authorization as a customer-data read, but return only
    // the capability's own envelope. No customer payload is returned.
    return this.dataSource.transaction(async (manager) => {
      const { support } = await this.authorizeSupportAccess(manager, sessionId, organizationId,
        staffUserId, staffAuthSessionId, capabilityToken);
      return { supportSession: { id: support.id, expiresAt: support.expiresAt } };
    });
  }

  async get(sessionId: string, staffUserId: string, staffAuthSessionId: string) {
    if (!isUUID(sessionId)) throw new BadRequestException('Invalid support session');
    return this.dataSource.transaction(async (manager) => {
      await this.assertCurrentStaffSession(manager, staffUserId, staffAuthSessionId);
      const record = await manager.getRepository(StaffSupportSession).findOne({
        where: { id: sessionId }, lock: { mode: 'pessimistic_read' },
      });
      if (!record || record.staffUserId !== staffUserId || record.staffAuthSessionId !== staffAuthSessionId) {
        throw new NotFoundException('Support session not found');
      }
      return this.response(record);
    });
  }

  async end(sessionId: string, staffUserId: string, staffAuthSessionId: string, requestId?: string) {
    if (!isUUID(sessionId)) throw new BadRequestException('Invalid support session');
    return this.dataSource.transaction(async (manager) => {
      await this.assertCurrentStaffSession(manager, staffUserId, staffAuthSessionId);
      const repo = manager.getRepository(StaffSupportSession);
      const record = await repo.findOne({ where: { id: sessionId }, lock: { mode: 'pessimistic_write' } });
      if (!record || record.staffUserId !== staffUserId || record.staffAuthSessionId !== staffAuthSessionId) {
        throw new NotFoundException('Support session not found');
      }
      if (record.revokedAt) return this.response(record);
      record.revokedAt = new Date();
      record.revokedByUserId = staffUserId;
      await repo.save(record);
      await manager.getRepository(AuditLog).save({
        organizationId: record.targetOrganizationId,
        actorId: staffUserId,
        actorType: 'trovan_operator',
        entityType: 'staff_support_session',
        entityId: record.id,
        action: 'support_session.end',
        source: 'staff_operations',
        previousValue: { revokedAt: null },
        newValue: { revokedAt: record.revokedAt.toISOString(), revokedByUserId: staffUserId,
          requestId: this.correlationId(requestId) },
      });
      return this.response(record);
    });
  }
}
