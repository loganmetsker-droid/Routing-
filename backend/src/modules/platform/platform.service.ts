import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'crypto';
import { EntityManager, IsNull, LessThanOrEqual, MoreThan, Repository } from 'typeorm';
import { ApiKey } from './entities/api-key.entity';
import { WebhookEndpoint } from './entities/webhook-endpoint.entity';
import { WebhookDelivery } from './entities/webhook-delivery.entity';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { CreateWebhookEndpointDto } from './dto/create-webhook-endpoint.dto';
import { UpdateWebhookEndpointDto } from './dto/update-webhook-endpoint.dto';
import {
  checkOutboundWebhookResolvedUrl,
  checkOutboundWebhookUrl,
} from '../../common/http/outbound-webhook-url.util';
import { createOutboundWebhookFetchInit } from '../../common/http/outbound-webhook-request.util';
import { readResponseTextLimited } from '../../common/http/response-body.util';
import { preparePinnedWebhook, type StartedWebhookRequest } from '../../common/http/outbound-webhook-transport.util';
import { assertOrganizationServiceActive } from '../organizations/service-access';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

type WebhookEventInput = {
  organizationId: string;
  eventType: string;
  payload: Record<string, unknown>;
  requestId?: string | null;
};

const DEFAULT_API_SCOPES = [
  'jobs:read',
  'customers:read',
  'drivers:read',
  'vehicles:read',
  'route-runs:read',
  'exceptions:read',
];

@Injectable()
export class PlatformService {
  private static activeWebhookAttempts = 0;
  private static readonly activeWebhookAttemptsByOrganization = new Map<string, number>();
  private readonly logger = new Logger(PlatformService.name);
  private readonly webhookResponseBodySuffix = '\n...[truncated]';
  private readonly maxWebhookEndpointsPerOrganization = 5;
  private readonly maxPendingWebhookDeliveriesPerOrganization = 500;
  private readonly webhookLeaseMilliseconds = 30_000;

  private async withWebhookAttemptSlot<T>(organizationId: string, operation: () => Promise<T>): Promise<T | null> {
    // Admission never parks a request in memory. The persisted PENDING row is
    // the queue, and the scheduled worker will retry it after a busy interval.
    if (PlatformService.activeWebhookAttempts >= 2 ||
      PlatformService.activeWebhookAttemptsByOrganization.has(organizationId)) return null;
    PlatformService.activeWebhookAttempts += 1;
    PlatformService.activeWebhookAttemptsByOrganization.set(organizationId, 1);
    try {
      return await operation();
    } finally {
      PlatformService.activeWebhookAttempts -= 1;
      PlatformService.activeWebhookAttemptsByOrganization.delete(organizationId);
    }
  }

  constructor(
    @InjectRepository(ApiKey)
    private readonly apiKeys: Repository<ApiKey>,
    @InjectRepository(WebhookEndpoint)
    private readonly webhookEndpoints: Repository<WebhookEndpoint>,
    @InjectRepository(WebhookDelivery)
    private readonly webhookDeliveries: Repository<WebhookDelivery>,
    private readonly configService: ConfigService,
  ) {}

  private getWebhookMaxResponseBodyBytes() {
    const raw = this.configService.get<string>(
      'WEBHOOK_MAX_RESPONSE_BODY_BYTES',
      '',
    );
    const parsed = Number.parseInt(String(raw || ''), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
    return 64 * 1024;
  }

  private async ensureWebhookTargetAllowed(url: string) {
    const urlCheck = await checkOutboundWebhookResolvedUrl(url, process.env);
    if (urlCheck.allowed === false) {
      throw new BadRequestException(urlCheck.reason);
    }
    return urlCheck.normalizedUrl;
  }

  private hashSecret(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }

  private constantTimeEquals(left: string, right: string) {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    if (leftBuffer.length !== rightBuffer.length) {
      return false;
    }
    return timingSafeEqual(leftBuffer, rightBuffer);
  }

  private normalizeScopes(scopes?: string[]) {
    const normalized = (scopes || DEFAULT_API_SCOPES)
      .map((scope) => String(scope || '').trim().toLowerCase())
      .filter(Boolean);
    return Array.from(new Set(normalized));
  }

  private buildApiKeyRecord(apiKey: ApiKey) {
    return {
      id: apiKey.id,
      organizationId: apiKey.organizationId,
      name: apiKey.name,
      prefix: apiKey.prefix,
      scopes: apiKey.scopes || [],
      lastUsedAt: apiKey.lastUsedAt?.toISOString() || null,
      revokedAt: apiKey.revokedAt?.toISOString() || null,
      createdByUserId: apiKey.createdByUserId || null,
      createdAt: apiKey.createdAt?.toISOString(),
      updatedAt: apiKey.updatedAt?.toISOString(),
    };
  }

  private buildWebhookEndpointRecord(endpoint: WebhookEndpoint) {
    return {
      id: endpoint.id,
      organizationId: endpoint.organizationId,
      name: endpoint.name,
      url: endpoint.url,
      subscribedEvents: endpoint.subscribedEvents || [],
      status: endpoint.status,
      lastDeliveryAt: endpoint.lastDeliveryAt?.toISOString() || null,
      lastFailure: endpoint.lastFailure || null,
      createdByUserId: endpoint.createdByUserId || null,
      createdAt: endpoint.createdAt?.toISOString(),
      updatedAt: endpoint.updatedAt?.toISOString(),
    };
  }

  private buildWebhookDeliveryRecord(delivery: WebhookDelivery) {
    return {
      id: delivery.id,
      endpointId: delivery.endpointId,
      organizationId: delivery.organizationId,
      eventType: delivery.eventType,
      status: delivery.status,
      requestId: delivery.requestId || null,
      attempts: delivery.attempts,
      responseStatus: delivery.responseStatus ?? null,
      failureReason: delivery.failureReason || null,
      payload: delivery.payload || {},
      deliveredAt: delivery.deliveredAt?.toISOString() || null,
      createdAt: delivery.createdAt?.toISOString(),
      updatedAt: delivery.updatedAt?.toISOString(),
    };
  }

  private async recordWebhookDeliveryOutcome(
    endpoint: WebhookEndpoint,
    delivery: WebhookDelivery,
    endpoints: Repository<WebhookEndpoint> = this.webhookEndpoints,
  ) {
    // Delivery completion owns only delivery health fields. Saving a stale
    // endpoint would undo an operator's pause, URL edit or secret rotation.
    await endpoints.update(
      { id: endpoint.id, organizationId: endpoint.organizationId },
      {
        lastFailure: delivery.failureReason || null,
        ...(delivery.status === 'DELIVERED' ? { lastDeliveryAt: delivery.deliveredAt } : {}),
      },
    );
  }

  private async completeClaimedWebhookDelivery(delivery: WebhookDelivery, endpoint?: WebhookEndpoint) {
    return this.webhookDeliveries.manager.transaction(async (manager) => {
      const deliveries = manager.getRepository(WebhookDelivery);
      const current = await deliveries.findOne({
        where: { id: delivery.id, organizationId: delivery.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!current || current.status !== 'PENDING' || current.leaseToken !== delivery.leaseToken) {
        return current || delivery;
      }
      current.status = delivery.status;
      current.attempts = delivery.attempts;
      current.responseStatus = delivery.responseStatus ?? null;
      current.responseBody = delivery.responseBody ?? null;
      current.failureReason = delivery.failureReason ?? null;
      current.deliveredAt = delivery.deliveredAt ?? null;
      current.leaseToken = null;
      current.leaseExpiresAt = null;
      await deliveries.save(current);
      if (endpoint) await this.recordWebhookDeliveryOutcome(endpoint, current, manager.getRepository(WebhookEndpoint));
      return current;
    });
  }

  async getOverview(organizationId: string) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [apiKeys, activeWebhooks, failedDeliveries, delivered24h] =
      await Promise.all([
        this.apiKeys.count({
          where: { organizationId, revokedAt: IsNull() },
        }),
        this.webhookEndpoints.count({
          where: { organizationId, status: 'ACTIVE' },
        }),
        this.webhookDeliveries.count({
          where: {
            organizationId,
            status: 'FAILED',
            createdAt: MoreThan(since),
          },
        }),
        this.webhookDeliveries.count({
          where: {
            organizationId,
            status: 'DELIVERED',
            createdAt: MoreThan(since),
          },
        }),
      ]);

    return {
      generatedAt: new Date().toISOString(),
      authMode: this.configService.get<string>('AUTH_PROVIDER', 'local-config'),
      apiKeysActive: apiKeys,
      webhooksActive: activeWebhooks,
      deliveriesLast24Hours: delivered24h,
      failuresLast24Hours: failedDeliveries,
      controls: {
        externalApiEnabled: true,
        signedWebhooksEnabled: true,
        requestIdsEnabled: true,
      },
    };
  }

  async createApiKey(
    organizationId: string,
    dto: CreateApiKeyDto,
    createdByUserId?: string,
  ) {
    const prefix = randomBytes(5).toString('hex');
    const secretPart = randomBytes(24).toString('hex');
    const rawKey = `trovan_${prefix}_${secretPart}`;
    const apiKey = await this.apiKeys.save(
      this.apiKeys.create({
        organizationId,
        name: dto.name.trim(),
        prefix,
        keyHash: this.hashSecret(rawKey),
        scopes: this.normalizeScopes(dto.scopes),
        createdByUserId: createdByUserId || null,
      }),
    );

    return {
      apiKey: this.buildApiKeyRecord(apiKey),
      secret: rawKey,
    };
  }

  async listApiKeys(organizationId: string) {
    const items = await this.apiKeys.find({
      where: { organizationId },
      order: { createdAt: 'DESC' },
    });
    return items.map((item) => this.buildApiKeyRecord(item));
  }

  async revokeApiKey(id: string, organizationId: string) {
    const apiKey = await this.apiKeys.findOne({ where: { id, organizationId } });
    if (!apiKey) {
      throw new NotFoundException(`API key not found: ${id}`);
    }
    apiKey.revokedAt = new Date();
    await this.apiKeys.save(apiKey);
    return this.buildApiKeyRecord(apiKey);
  }

  async authenticateApiKey(rawKey: string) {
    const trimmed = String(rawKey || '').trim();
    const parts = trimmed.split('_');
    if (parts.length < 3 || parts[0] !== 'trovan') {
      return null;
    }

    const prefix = parts[1];
    const apiKey = await this.apiKeys.findOne({ where: { prefix } });
    if (!apiKey || apiKey.revokedAt) {
      return null;
    }

    const hash = this.hashSecret(trimmed);
    if (!this.constantTimeEquals(apiKey.keyHash, hash)) {
      return null;
    }

    try {
      await assertOrganizationServiceActive(this.apiKeys.manager, apiKey.organizationId);
    } catch {
      return null;
    }

    // Never save the snapshot loaded above: a concurrent revocation must not
    // be overwritten by the usage timestamp, nor authorize this request.
    const lastUsedAt = new Date();
    const touched = await this.apiKeys.update(
      { id: apiKey.id, organizationId: apiKey.organizationId, keyHash: apiKey.keyHash, revokedAt: IsNull() },
      { lastUsedAt },
    );
    if (touched.affected !== 1) return null;
    apiKey.lastUsedAt = lastUsedAt;
    return this.buildApiKeyRecord(apiKey);
  }

  async createWebhookEndpoint(
    organizationId: string,
    dto: CreateWebhookEndpointDto,
    createdByUserId?: string,
  ) {
    const urlCheck = checkOutboundWebhookUrl(dto.url, process.env);
    if (urlCheck.allowed === false) {
      throw new BadRequestException(urlCheck.reason);
    }
    const normalizedUrl = await this.ensureWebhookTargetAllowed(
      urlCheck.normalizedUrl,
    );

    const generatedSecret =
      dto.signingSecret?.trim() || randomBytes(24).toString('hex');
    const endpoint = await this.webhookEndpoints.manager.transaction(async (manager) => {
      // The organization row serializes concurrent registrations for this
      // tenant. A plain count followed by save would let racing creates pass.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Organization not found');
      await assertOrganizationServiceActive(manager, organizationId);
      const endpoints = manager.getRepository(WebhookEndpoint);
      if (await endpoints.count({ where: { organizationId } }) >= this.maxWebhookEndpointsPerOrganization) {
        throw new BadRequestException('A maximum of five webhook endpoints is allowed');
      }
      return endpoints.save(endpoints.create({
        organizationId,
        name: dto.name.trim(),
        url: normalizedUrl,
        signingSecret: generatedSecret,
        subscribedEvents: Array.from(
          new Set((dto.subscribedEvents || ['*']).map((event) => event.trim())),
        ),
        createdByUserId: createdByUserId || null,
      }));
    });

    return {
      endpoint: this.buildWebhookEndpointRecord(endpoint),
      signingSecret: generatedSecret,
    };
  }

  async listWebhookEndpoints(organizationId: string) {
    const items = await this.webhookEndpoints.find({
      where: { organizationId },
      order: { createdAt: 'DESC' },
    });
    return items.map((item) => this.buildWebhookEndpointRecord(item));
  }

  async updateWebhookEndpoint(
    id: string,
    organizationId: string,
    dto: UpdateWebhookEndpointDto,
  ) {
    const endpoint = await this.webhookEndpoints.findOne({
      where: { id, organizationId },
    });
    if (!endpoint) {
      throw new NotFoundException(`Webhook endpoint not found: ${id}`);
    }

    const patch: Partial<WebhookEndpoint> = {};
    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.url !== undefined) {
      const urlCheck = checkOutboundWebhookUrl(dto.url, process.env);
      if (urlCheck.allowed === false) {
        throw new BadRequestException(urlCheck.reason);
      }
      patch.url = await this.ensureWebhookTargetAllowed(
        urlCheck.normalizedUrl,
      );
    }
    if (dto.subscribedEvents !== undefined) {
      patch.subscribedEvents = Array.from(
        new Set(dto.subscribedEvents.map((event) => event.trim()).filter(Boolean)),
      );
    }
    if (dto.status !== undefined) patch.status = dto.status;

    const current = await this.webhookEndpoints.manager.transaction(async (manager) => {
      const endpoints = manager.getRepository(WebhookEndpoint);
      // A send holds a shared endpoint lock until its body is sent. Serialize
      // configuration changes with that boundary, without holding a lock
      // during URL validation or the receiver's response latency.
      const locked = await endpoints.findOne({
        where: { id, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException(`Webhook endpoint not found: ${id}`);
      if (Object.keys(patch).length) await endpoints.update({ id, organizationId }, patch);
      return endpoints.findOneByOrFail({ id, organizationId });
    });
    return this.buildWebhookEndpointRecord(current);
  }

  async rotateWebhookSigningSecret(id: string, organizationId: string) {
    const endpoint = await this.webhookEndpoints.findOne({
      where: { id, organizationId },
    });
    if (!endpoint) {
      throw new NotFoundException(`Webhook endpoint not found: ${id}`);
    }

    const signingSecret = randomBytes(24).toString('hex');
    const current = await this.webhookEndpoints.manager.transaction(async (manager) => {
      const endpoints = manager.getRepository(WebhookEndpoint);
      const locked = await endpoints.findOne({
        where: { id, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException(`Webhook endpoint not found: ${id}`);
      await endpoints.update({ id, organizationId }, { signingSecret });
      return endpoints.findOneByOrFail({ id, organizationId });
    });

    return {
      webhook: this.buildWebhookEndpointRecord(current),
      signingSecret,
    };
  }

  async listWebhookDeliveries(organizationId: string, endpointId?: string) {
    const items = await this.webhookDeliveries.find({
      where: endpointId
        ? { organizationId, endpointId }
        : { organizationId },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    return items.map((item) => this.buildWebhookDeliveryRecord(item));
  }

  private async claimWebhookDelivery(organizationId: string, deliveryId: string): Promise<WebhookDelivery | null> {
    return this.webhookDeliveries.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!organization) return null;
      // One database-wide claim gate prevents two application processes from
      // each admitting two sends against the same small PostgreSQL pool.
      await manager.query('SELECT pg_advisory_xact_lock(1790042, 1)');
      const deliveries = manager.getRepository(WebhookDelivery);
      const delivery = await deliveries.findOne({
        where: { id: deliveryId, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      const now = new Date();
      if (!delivery || delivery.status !== 'PENDING' ||
        (delivery.leaseExpiresAt && delivery.leaseExpiresAt > now)) return null;

      const access = await manager.getRepository(OrganizationServiceAccess).findOne({ where: { organizationId } });
      if (access?.status === 'suspended' || (access?.version ?? 0) !== delivery.serviceAccessVersion) {
        delivery.status = 'SKIPPED';
        delivery.failureReason = 'Customer service changed before webhook delivery';
        delivery.leaseToken = null;
        delivery.leaseExpiresAt = null;
        return deliveries.save(delivery);
      }
      const active = { status: 'PENDING' as const, leaseExpiresAt: MoreThan(now) };
      if (await deliveries.count({ where: active }) >= 2 ||
        await deliveries.count({ where: { ...active, organizationId } }) >= 1) return null;
      delivery.leaseToken = randomUUID();
      delivery.leaseExpiresAt = new Date(now.getTime() + this.webhookLeaseMilliseconds);
      delivery.attempts = (delivery.attempts || 0) + 1;
      return deliveries.save(delivery);
    });
  }

  private async processPendingWebhookDelivery(organizationId: string, deliveryId: string) {
    return this.withWebhookAttemptSlot(organizationId, async () => {
      const claimed = await this.claimWebhookDelivery(organizationId, deliveryId);
      if (!claimed || claimed.status !== 'PENDING') return claimed;
      const endpoint = await this.webhookEndpoints.findOne({
        where: { id: claimed.endpointId, organizationId },
      });
      return this.runWebhookAttempt(claimed, endpoint, claimed.deliveryMode || 'dispatch');
    });
  }

  /** Bounded, repeatable drain: a new process can recover unclaimed/expired rows. */
  async drainPendingWebhookDeliveries() {
    const due = '(delivery.leaseExpiresAt IS NULL OR delivery.leaseExpiresAt <= :now)';
    const organizations = await this.webhookDeliveries.createQueryBuilder('delivery')
      .select('delivery.organizationId', 'organizationId')
      .addSelect('MIN(delivery.createdAt)', 'oldest')
      .where('delivery.status = :status', { status: 'PENDING' })
      .andWhere(due, { now: new Date() })
      .groupBy('delivery.organizationId')
      .orderBy('oldest', 'ASC')
      .limit(8)
      .getRawMany<{ organizationId: string }>();
    const outcomes = await Promise.all(organizations.map(async ({ organizationId }) => {
      const delivery = await this.webhookDeliveries.findOne({
        where: [
          { organizationId, status: 'PENDING', leaseExpiresAt: IsNull() },
          { organizationId, status: 'PENDING', leaseExpiresAt: LessThanOrEqual(new Date()) },
        ],
        order: { createdAt: 'ASC' },
      });
      return delivery ? this.processPendingWebhookDelivery(organizationId, delivery.id) : null;
    }));
    return outcomes.filter(Boolean).length;
  }

  @Interval(1000)
  async drainWebhookOutboxTick() {
    if (process.env.ENABLE_SCHEDULER !== '1') return;
    try { await this.drainPendingWebhookDeliveries(); }
    catch (error) {
      this.logger.error(`Webhook outbox drain failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async runWebhookAttempt(
    delivery: WebhookDelivery,
    selectedEndpoint: WebhookEndpoint | null,
    mode: 'dispatch' | 'replay',
  ): Promise<WebhookDelivery> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let prepared: Awaited<ReturnType<typeof preparePinnedWebhook>> | undefined;
    let preparationError: unknown;
    try {
      if (selectedEndpoint) {
        try { prepared = await preparePinnedWebhook(selectedEndpoint.url); }
        catch (error) { preparationError = error; }
      }

      let currentEndpoint: WebhookEndpoint | undefined;
      let started: StartedWebhookRequest | undefined;
      let sendError: unknown;
      let skippedReason: string | undefined;
      let claimLost = false;
      await this.webhookDeliveries.manager.transaction(async (manager) => {
        const organization = await manager.getRepository(Organization).findOne({
          where: { id: delivery.organizationId }, lock: { mode: 'pessimistic_read' },
        });
        if (!organization) throw new UnauthorizedException('Customer service is unavailable');
        const freshDelivery = await manager.getRepository(WebhookDelivery).findOne({
          where: { id: delivery.id, organizationId: delivery.organizationId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!freshDelivery || freshDelivery.status !== 'PENDING' ||
          freshDelivery.leaseToken !== delivery.leaseToken) { claimLost = true; return; }
        delivery = freshDelivery;
        const access = await manager.getRepository(OrganizationServiceAccess).findOne({
          where: { organizationId: delivery.organizationId },
        });
        if (access?.status === 'suspended' || (access?.version ?? 0) !== delivery.serviceAccessVersion) {
          skippedReason = 'Customer service changed before webhook delivery';
          return;
        }
        const endpoint = await manager.getRepository(WebhookEndpoint).findOne({
          where: { id: delivery.endpointId, organizationId: delivery.organizationId },
          lock: { mode: 'pessimistic_read' },
        });
        if (!endpoint) {
          skippedReason = 'Webhook endpoint is no longer active or subscribed';
          return;
        }
        if (mode === 'dispatch' && (
          endpoint.status !== 'ACTIVE' ||
          !(endpoint.subscribedEvents || []).some((event) => event === '*' || event === delivery.eventType)
        )) {
          skippedReason = 'Webhook endpoint is no longer active or subscribed';
          return;
        }
        // A URL edit after DNS validation must not send to the old destination.
        if (endpoint.url !== selectedEndpoint?.url) {
          skippedReason = 'Webhook endpoint changed before delivery';
          return;
        }
        currentEndpoint = endpoint;
        if (preparationError) { sendError = preparationError; return; }
        if (!prepared) throw new Error('Webhook destination was not prepared');

        const body = JSON.stringify({
          id: delivery.id, type: delivery.eventType, createdAt: delivery.createdAt.toISOString(),
          requestId: mode === 'replay' ? delivery.requestId || delivery.id : delivery.requestId || null,
          data: delivery.payload || {},
        });
        const timestamp = Date.now().toString();
        const signature = createHmac('sha256', endpoint.signingSecret)
          .update(`${timestamp}.${body}`).digest('hex');
        try {
          started = prepared(createOutboundWebhookFetchInit({
            eventType: delivery.eventType, signature, timestamp,
            requestId: delivery.requestId || delivery.id,
          }, body, controller.signal));
          // Suspension takes the exclusive organization lock. Hold our shared
          // lock only until the request body is sent, never for receiver latency.
          await started.sent;
        } catch (error) {
          sendError = error;
        }
      });

      if (claimLost) {
        return (await this.webhookDeliveries.findOne({ where: { id: delivery.id } })) || delivery;
      }
      if (skippedReason) {
        delivery.status = 'SKIPPED';
        delivery.failureReason = skippedReason;
        return this.completeClaimedWebhookDelivery(delivery);
      }
      if (!currentEndpoint) throw new Error('Webhook endpoint was not selected');
      try {
        if (sendError) throw sendError;
        if (!started) throw new Error('Webhook request was not started');
        const response = await started.response;
        const captured = await readResponseTextLimited(response, this.getWebhookMaxResponseBodyBytes());
        delivery.responseStatus = response.status;
        delivery.responseBody = captured.truncated
          ? `${captured.text}${this.webhookResponseBodySuffix}` : captured.text;
        if (!response.ok) {
          delivery.status = 'FAILED';
          delivery.failureReason = `Webhook returned ${response.status}`;
        } else {
          delivery.status = 'DELIVERED';
          delivery.deliveredAt = new Date();
          delivery.failureReason = null;
        }
      } catch (error) {
        delivery.status = 'FAILED';
        delivery.failureReason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Webhook delivery failed for endpoint ${currentEndpoint.id}: ${delivery.failureReason}`);
      }
      return this.completeClaimedWebhookDelivery(delivery, currentEndpoint);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async stageWebhookEvent(manager: EntityManager, input: WebhookEventInput) {
    const organization = await manager.getRepository(Organization).findOne({
      where: { id: input.organizationId }, lock: { mode: 'pessimistic_read' },
    });
    if (!organization) throw new UnauthorizedException('Customer service is unavailable');
    // Job and route writers hold a shared organization lock. This tenant-scoped
    // transaction lock serializes their backlog counts without upgrading that
    // row lock or serializing unrelated customers.
    await manager.query('SELECT pg_advisory_xact_lock(1790043, hashtext($1))', [input.organizationId]);
    const eligible = (await manager.getRepository(WebhookEndpoint).find({
      where: { organizationId: input.organizationId, status: 'ACTIVE' },
    })).filter((endpoint) => (endpoint.subscribedEvents || []).some((event) =>
      event === '*' || event === input.eventType));
    if (!eligible.length) return [];
    const access = await manager.getRepository(OrganizationServiceAccess).findOne({
      where: { organizationId: input.organizationId },
    });
    const repo = manager.getRepository(WebhookDelivery);
    if (access?.status !== 'suspended' &&
      await repo.count({ where: { organizationId: input.organizationId, status: 'PENDING' } }) + eligible.length >
      this.maxPendingWebhookDeliveriesPerOrganization) {
      throw new ServiceUnavailableException('Webhook backlog is full; retry the request');
    }
    return repo.save(eligible.map((endpoint) => repo.create({
      endpointId: endpoint.id, organizationId: endpoint.organizationId,
      eventType: input.eventType, requestId: input.requestId || null,
      payload: input.payload, status: access?.status === 'suspended' ? 'SKIPPED' : 'PENDING',
      failureReason: access?.status === 'suspended' ? 'Customer service is unavailable' : null,
      serviceAccessVersion: access?.version ?? 0,
      deliveryMode: 'dispatch', attempts: 0,
    })));
  }

  async dispatchWebhookEvent(input: WebhookEventInput, transactionManager?: EntityManager) {
    const deliveries = transactionManager
      ? await this.stageWebhookEvent(transactionManager, input)
      : await this.webhookDeliveries.manager.transaction(async (manager) => {
        const organization = await manager.getRepository(Organization).findOne({
          where: { id: input.organizationId }, lock: { mode: 'pessimistic_write' },
        });
        if (!organization) throw new UnauthorizedException('Customer service is unavailable');
        return this.stageWebhookEvent(manager, input);
      });
    // A domain writer's transaction has not committed yet. Never send an event
    // or report delivery here; the scheduled worker picks up committed rows.
    if (transactionManager) return {
      delivered: 0,
      skipped: deliveries.filter((delivery) => delivery.status === 'SKIPPED').length,
      failed: 0,
      queued: deliveries.filter((delivery) => delivery.status === 'PENDING').length,
    };
    const results = await Promise.all(deliveries.map(async (delivery) => {
      if (delivery.status !== 'PENDING') return delivery.status;
      const result = await this.processPendingWebhookDelivery(input.organizationId, delivery.id);
      return result?.status || (await this.webhookDeliveries.findOne({
        where: { id: delivery.id, organizationId: input.organizationId },
      }))?.status || 'PENDING';
    }));
    return {
      delivered: results.filter((result) => result === 'DELIVERED').length,
      skipped: results.filter((result) => result === 'SKIPPED').length,
      failed: results.filter((result) => result === 'FAILED').length,
      queued: results.filter((result) => result === 'PENDING').length,
    };
  }

  async replayWebhookDelivery(organizationId: string, deliveryId: string) {
    const delivery = await this.webhookDeliveries.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new UnauthorizedException('Customer service is unavailable');
      await assertOrganizationServiceActive(manager, organizationId);
      const repo = manager.getRepository(WebhookDelivery);
      const current = await repo.findOne({
        where: { id: deliveryId, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!current) throw new NotFoundException(`Webhook delivery not found: ${deliveryId}`);
      if (current.status === 'PENDING') throw new ConflictException('Webhook delivery is already queued');
      if (!await manager.getRepository(WebhookEndpoint).findOne({
        where: { id: current.endpointId, organizationId },
      })) throw new NotFoundException(`Webhook endpoint not found for delivery: ${current.endpointId}`);
      if (await repo.count({ where: { organizationId, status: 'PENDING' } }) >=
        this.maxPendingWebhookDeliveriesPerOrganization) {
        throw new ServiceUnavailableException('Webhook backlog is full; retry the request');
      }
      const access = await manager.getRepository(OrganizationServiceAccess).findOne({ where: { organizationId } });
      current.status = 'PENDING';
      current.deliveryMode = 'replay';
      current.serviceAccessVersion = access?.version ?? 0;
      current.leaseToken = null;
      current.leaseExpiresAt = null;
      current.responseStatus = null;
      current.responseBody = null;
      current.failureReason = null;
      current.deliveredAt = null;
      return repo.save(current);
    });
    const result = await this.processPendingWebhookDelivery(organizationId, delivery.id);
    return this.buildWebhookDeliveryRecord(result || (await this.webhookDeliveries.findOne({
      where: { id: delivery.id, organizationId },
    })) || delivery);
  }
}
