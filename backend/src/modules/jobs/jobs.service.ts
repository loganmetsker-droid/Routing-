import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { ConfigService } from '@nestjs/config';
import { Job, JobStatus, JobPriority, BillingStatus } from './entities/job.entity';
import { Customer } from '../customers/entities/customer.entity';
import { Route } from '../dispatch/entities/route.entity';
import { CreateJobDto } from './dto/create-job.dto';
import { MAX_JOBS_PER_IMPORT } from './dto/import-jobs.dto';
import { UpdateJobDto } from './dto/update-job.dto';
import { UpdateBillingDto } from './dto/update-billing.dto';
import { UpdateLifecycleDto } from './dto/update-lifecycle.dto';
import { Between, In, IsNull } from 'typeorm';
import {
  JOB_ALLOWED_TRANSITIONS,
  normalizeLifecycleJobStatus,
} from './jobs-workflow';
import { PlatformService } from '../platform/platform.service';
import {
  evaluateJobRoutingReadiness,
  type JobRoutingReadiness,
} from '@shared/contracts';
import { buildDefaultJobRoutingRequirements } from './job-routing-defaults';
import {
  buildGeocodingRequest,
  coordinateFromGeocodingResponse,
  getMapboxMonthlyRequestLimit,
} from '../../common/routing/geocoding-config.util';
import { reserveMapboxGeocode } from '../../common/routing/mapbox-geocoding-budget.util';
import { AuditService } from '../../common/audit/audit.service';
import { AccessCodeCryptoService, maskJobAccessCode } from '../../common/security/access-code-crypto.service';
import { Organization } from '../organizations/entities/organization.entity';
import { assertOrganizationServiceActive } from '../organizations/service-access';
import { AuditLog } from '../../common/audit/audit-log.entity';
import { randomUUID } from 'node:crypto';
import { FleetCargoProfile } from './entities/fleet-cargo-profile.entity';
import { cleanCargoLoad, hasConfirmedCargo, makeCargoConfirmation, measuredCargo, measuredManifest } from './cargo-confirmation';

type Actor = {
  userId?: string;
  organizationId?: string;
  roles?: string[];
};

type StructuredAddress = {
  line1?: string;
  line2?: string | null;
  city?: string;
  state?: string;
  zip?: string;
} | null | undefined;

type JobCoordinate = { lat: number; lng: number };

const GEOCODE_CACHE_MAX_ENTRIES = 256;
const GEOCODE_CACHE_MAX_KEY_LENGTH = 512;

const ROUTING_CRITICAL_JOB_FIELDS = new Set<keyof UpdateJobDto>([
  'customerId',
  'customerName',
  'customerPhone',
  'customerEmail',
  'pickupAddress',
  'deliveryAddress',
  'pickupAddressStructured',
  'deliveryAddressStructured',
  'pickupLocation',
  'deliveryLocation',
  'timeWindowStart',
  'timeWindowEnd',
  'weight',
  'volume',
  'quantity',
  'priority',
  'estimatedDuration',
  'specialInstructions',
  'routingRequirements',
]);

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);
  private readonly geocodeCache = new Map<string, JobCoordinate | null>();

  private cacheGeocode(cacheKey: string, coordinate: JobCoordinate | null): void {
    // A long-running API process must not retain every distinct address ever
    // imported. Oversized keys are never cached, including failed lookups.
    if (cacheKey.length > GEOCODE_CACHE_MAX_KEY_LENGTH) return;
    this.geocodeCache.delete(cacheKey);
    this.geocodeCache.set(cacheKey, coordinate);
    if (this.geocodeCache.size > GEOCODE_CACHE_MAX_ENTRIES) {
      const oldest = this.geocodeCache.keys().next().value;
      if (oldest !== undefined) this.geocodeCache.delete(oldest);
    }
  }

  // Capacity constraints (configurable)
  private readonly MAX_WEIGHT_KG = 10000; // 10 tons
  private readonly MAX_VOLUME_M3 = 50; // 50 cubic meters
  private readonly MAX_QUANTITY = 1000; // 1000 items
  constructor(
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    @InjectRepository(Customer)
    private readonly customerRepository: Repository<Customer>,
    @Optional()
    @InjectQueue('jobs')
    private readonly jobQueue?: Queue,
    @Optional()
    private readonly platformService?: PlatformService,
    @Optional()
    private readonly configService?: ConfigService,
    @Optional()
    private readonly audit?: AuditService,
    @Optional()
    private readonly accessCodes?: AccessCodeCryptoService,
  ) {}

  private normalizeCoordinate(value: unknown): JobCoordinate | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as Record<string, unknown>;
    const geoJsonCoordinates = Array.isArray(record.coordinates)
      ? record.coordinates
      : undefined;
    const lat = Number(
      record.lat ??
        record.latitude ??
        (geoJsonCoordinates && geoJsonCoordinates.length >= 2
          ? geoJsonCoordinates[1]
          : Number.NaN),
    );
    const lng = Number(
      record.lng ??
        record.longitude ??
        (geoJsonCoordinates && geoJsonCoordinates.length >= 2
          ? geoJsonCoordinates[0]
          : Number.NaN),
    );
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return undefined;
    return { lat, lng };
  }

  private geocodingEnv(): NodeJS.ProcessEnv {
    const configured = (key: string) => this.configService?.get<string>(key);
    return {
      ...process.env,
      NODE_ENV: configured('NODE_ENV') || process.env.NODE_ENV,
      GEOCODING_PROVIDER:
        configured('GEOCODING_PROVIDER') || process.env.GEOCODING_PROVIDER,
      GEOCODING_API_KEY:
        configured('GEOCODING_API_KEY') || process.env.GEOCODING_API_KEY,
      GEOCODING_PERMANENT_ENABLED:
        configured('GEOCODING_PERMANENT_ENABLED') ?? process.env.GEOCODING_PERMANENT_ENABLED,
      GEOCODING_MONTHLY_REQUEST_LIMIT:
        configured('GEOCODING_MONTHLY_REQUEST_LIMIT') ?? process.env.GEOCODING_MONTHLY_REQUEST_LIMIT,
      GEOCODING_BASE_URL:
        configured('GEOCODING_BASE_URL') || process.env.GEOCODING_BASE_URL,
      GEOCODING_COUNTRY:
        configured('GEOCODING_COUNTRY') || process.env.GEOCODING_COUNTRY,
      GEOCODING_USER_AGENT:
        configured('GEOCODING_USER_AGENT') || process.env.GEOCODING_USER_AGENT,
    };
  }

  private async geocodeAddress(address?: string | null): Promise<JobCoordinate | undefined> {
    const normalizedAddress = address?.trim();
    if (!normalizedAddress) {
      return undefined;
    }

    const env = this.geocodingEnv();
    const request = buildGeocodingRequest(normalizedAddress, env);
    if (!request) return undefined;

    const cacheKey = `${request.provider}:${env.GEOCODING_COUNTRY || 'us'}:${normalizedAddress.toLowerCase()}`;
    if (this.geocodeCache.has(cacheKey)) {
      return this.geocodeCache.get(cacheKey) || undefined;
    }

    if (request.provider === 'mapbox') {
      try {
        const queue = this.jobQueue;
        if (!queue || !(await reserveMapboxGeocode(
          queue.client,
          queue.toKey('mapbox-permanent-geocoding'),
          getMapboxMonthlyRequestLimit(env),
        ))) return undefined;
      } catch {
        // A missing/unavailable counter is not permission to make a paid lookup.
        return undefined;
      }
    }

    const timeoutMs = Number(this.configService?.get('GEOCODING_TIMEOUT_MS', 5000));
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      Number.isFinite(timeoutMs) ? Math.min(15_000, Math.max(1, timeoutMs)) : 5000,
    );

    try {
      const response = await fetch(request.url, {
        headers: request.headers,
        signal: controller.signal,
        redirect: request.provider === 'mapbox' ? 'error' : 'follow',
      });

      if (!response.ok) {
        this.logger.warn(
          `${request.provider} geocoding failed with HTTP ${response.status}`,
        );
        return undefined;
      }

      const payload = await response.json();
      const coordinate = this.normalizeCoordinate(
        coordinateFromGeocodingResponse(request.provider, payload),
      );
      this.cacheGeocode(cacheKey, coordinate || null);
      if (!coordinate) {
        this.logger.warn(`${request.provider} returned no usable geocode result`);
      }
      return coordinate;
    } catch {
      this.logger.warn(`${request.provider} geocoding request failed`);
      return undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async resolveLocation(
    providedLocation: unknown,
    address?: string | null,
  ): Promise<JobCoordinate | undefined> {
    return this.normalizeCoordinate(providedLocation) || this.geocodeAddress(address);
  }

  private normalizeAddressString(
    structured?: StructuredAddress,
  ): string | undefined {
    if (!structured || !structured.line1) {
      return undefined;
    }
    const parts = [
      structured.line1,
      structured.line2 || undefined,
      [structured.city, structured.state, structured.zip]
        .filter(Boolean)
        .join(' ')
        .trim() || undefined,
    ].filter(Boolean);
    return parts.join(', ');
  }

  private normalizeStructuredAddress<T extends StructuredAddress>(structured: T): T {
    if (!structured) return structured;
    const normalized = {
      ...structured,
      line1: structured.line1?.trim() || '',
      line2: structured.line2?.trim() || null,
      city: structured.city?.trim() || '',
      state: structured.state?.trim().toUpperCase() || '',
      zip: structured.zip?.trim() || '',
    };
    return normalized as T;
  }

  private normalizeLifecycleStatus(status: JobStatus): JobStatus {
    return normalizeLifecycleJobStatus(status);
  }

  private ensureValidStatusTransition(current: JobStatus, next: JobStatus) {
    const normalizedCurrent = this.normalizeLifecycleStatus(current);
    const normalizedNext = this.normalizeLifecycleStatus(next);

    if (normalizedCurrent === normalizedNext) {
      return normalizedNext;
    }

    const allowed = JOB_ALLOWED_TRANSITIONS[normalizedCurrent] || [];
    if (!allowed.includes(normalizedNext)) {
      throw new BadRequestException(
        `Invalid job transition: ${normalizedCurrent} -> ${normalizedNext}`,
      );
    }

    return normalizedNext;
  }

  private organizationWhere(actor?: Actor) {
    if (!actor?.organizationId) {
      throw new ForbiddenException('Organization scope required');
    }
    return { organizationId: actor.organizationId } as const;
  }

  private async withActiveJobWrite<T>(
    organizationId: string,
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.jobRepository.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new UnauthorizedException('Customer service is unavailable');
      await assertOrganizationServiceActive(manager, organizationId);
      return work(manager);
    });
  }

  private async stageJobWebhook(manager: EntityManager, job: Job, eventType: 'job.created' | 'job.updated') {
    if (!job.organizationId) return;
    const {cargoConfirmation: _receipt, ...visible} = job;
    await this.platformService?.dispatchWebhookEvent({
      organizationId: job.organizationId,
      eventType,
      payload: { job: maskJobAccessCode(visible) },
    }, manager);
  }

  private async findJobForWrite(manager: EntityManager, id: string, organizationId: string) {
    const job = await manager.getRepository(Job).findOne({
      where: { id, organizationId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!job) throw new NotFoundException(`Job with ID ${id} not found`);
    return job;
  }

  private assertGenericJobRouteIntegrity(
    current: Job,
    update: Pick<UpdateJobDto, 'assignedRouteId' | 'status' | 'completedAt'>,
  ) {
    if (update.status && update.status !== current.status && this.operationalCargoStatus(update.status) && !hasConfirmedCargo(current)) {
      throw new ConflictException('Cargo confirmation required before operational assignment or dispatch.');
    }
    if (update.assignedRouteId !== undefined &&
        update.assignedRouteId !== current.assignedRouteId) {
      throw new ConflictException('Route assignment changes require planning or dispatch');
    }
    if (current.assignedRouteId &&
        (update.status === JobStatus.COMPLETED || update.completedAt !== undefined)) {
      throw new ConflictException('Routed job completion requires the route stop/proof workflow');
    }
  }

  private operationalCargoStatus(status: string) {
    return [JobStatus.ASSIGNED, JobStatus.IN_PROGRESS].includes(normalizeLifecycleJobStatus(status));
  }

  private cargoActor(actor: Actor | undefined, roles: string[]) {
    if (!actor?.organizationId || !actor.userId || !roles.some(role => actor.roles?.includes(role))) {
      throw new ForbiddenException('A scoped fleet operator is required.');
    }
    return { organizationId: actor.organizationId, actorId: actor.userId };
  }

  async listCargoProfiles(actor?: Actor) {
    const { organizationId } = this.cargoActor(actor, ['OWNER','ADMIN','DISPATCHER']);
    return this.jobRepository.manager.getRepository(FleetCargoProfile).find({where:{organizationId},order:{name:'ASC',id:'ASC'}});
  }

  async approveCargoProfile(body: Record<string, unknown>, actor?: Actor) {
    const { organizationId, actorId } = this.cargoActor(actor, ['OWNER','ADMIN']);
    if (!body || Object.keys(body).some(k => !['name','load'].includes(k)) ||
        typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) throw new BadRequestException('A profile name of 1–100 characters and measured load are required.');
    const name = body.name.trim(), load = cleanCargoLoad(body.load);
    return this.withActiveJobWrite(organizationId, async manager => {
      const profiles = manager.getRepository(FleetCargoProfile);
      let profile: FleetCargoProfile;
      try { profile = await profiles.save(profiles.create({organizationId, name, load, approvedBy:actorId})); }
      catch (error) { if ((error as {code?:string}).code === '23505') throw new ConflictException('That fleet profile name already exists.'); throw error; }
      await manager.getRepository(AuditLog).insert({ organizationId, actorId, actorType:'user', entityType:'cargo_profile',
        entityId:profile.id, source:'fleet', action:'cargo.profile.approved', newValue:{profileId:profile.id, load} });
      return profile;
    });
  }

  async setSignaturePolicy(id: string, body: Record<string, unknown>, actor?: Actor) {
    const { organizationId, actorId } = this.cargoActor(actor, ['OWNER', 'ADMIN', 'DISPATCHER']);
    if (!body || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 1 ||
        typeof body.delivery !== 'boolean' ||
        Object.keys(body).some(key => !['expectedRevision', 'delivery', 'pickup'].includes(key))) {
      throw new BadRequestException('Choose whether a signature is required at each stop.');
    }
    const { delivery, pickup } = body;
    return this.withActiveJobWrite(organizationId, async manager => {
      const job = await this.findJobForWrite(manager, id, organizationId);
      if (job.revision !== body.expectedRevision || job.assignedRouteId ||
          ![JobStatus.PENDING, JobStatus.UNSCHEDULED].includes(job.status)) {
        throw new ConflictException('Refresh and review the unassigned job before changing signatures.');
      }
      if (job.pickupAddress ? typeof pickup !== 'boolean' : pickup !== undefined) {
        throw new BadRequestException('The signature choices must match the stops on this job.');
      }
      const previousValue = job.signaturePolicy ?? null;
      if (previousValue?.delivery === delivery && previousValue.pickup === pickup) return this.withRoutingReadiness(job);
      job.signaturePolicy = { id: randomUUID(), delivery, ...(typeof pickup === 'boolean' ? { pickup } : {}) };
      const saved = await manager.getRepository(Job).save(job);
      await manager.getRepository(AuditLog).insert({
        organizationId, actorId, actorType: 'user', entityType: 'job', entityId: id, source: 'fleet',
        action: 'job.signature-policy.confirmed', previousValue,
        newValue: { ...saved.signaturePolicy, revision: saved.revision },
      });
      return this.withRoutingReadiness(saved);
    });
  }

  async confirmCargo(id: string, body: Record<string, unknown>, actor?: Actor) {
    const { organizationId, actorId } = this.cargoActor(actor, ['OWNER','ADMIN','DISPATCHER']);
    const source = body?.source;
    if (!body || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 1 ||
        !(source === 'measured' || source === 'fleet_profile' || source === 'manifest') ||
        Object.keys(body).some(k => !['source','expectedRevision',...(source === 'manifest' ? [] : [source === 'measured' ? 'load' : 'profileId'])].includes(k))) {
      throw new BadRequestException('Select exactly one confirmation method and supply the current job revision.');
    }
    const profileId = source === 'fleet_profile' ? body.profileId : undefined;
    if (source === 'fleet_profile' && !(typeof profileId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(profileId))) throw new BadRequestException('Select an approved fleet profile.');
    return this.withActiveJobWrite(organizationId, async manager => {
      const job = await this.findJobForWrite(manager,id,organizationId);
      if (job.revision !== body.expectedRevision) throw new ConflictException('Job changed. Refresh and review the current measurements before confirming.');
      if (job.assignedRouteId || ![JobStatus.PENDING,JobStatus.UNSCHEDULED].includes(job.status)) throw new ConflictException('Only pending, unassigned work can be confirmed. Replan assigned work first.');
      const profile = typeof profileId === 'string' ? await manager.getRepository(FleetCargoProfile).findOneBy({id:profileId,organizationId}) : null;
      if (source === 'fleet_profile' && !profile) throw new NotFoundException('Approved fleet profile not found.');
      const load = source === 'manifest' ? measuredManifest(job.routingRequirements?.load) :
        measuredCargo(job.routingRequirements?.load,cleanCargoLoad(profile ? profile.load : body.load));
      if (load.totalWeightKg! > this.MAX_WEIGHT_KG || load.totalVolumeM3! > this.MAX_VOLUME_M3) throw new BadRequestException('Measured cargo exceeds the supported job capacity; review the load.');
      const previous = job.cargoConfirmation ?? null;
      job.routingRequirements = {...job.routingRequirements,load};
      // Legacy scalar weight/volume drive some capacity readers. Never confuse package count with pallet count.
      job.weight = load.totalWeightKg!;
      job.volume = load.totalVolumeM3!;
      job.cargoConfirmation = makeCargoConfirmation(job,actorId,source,profile?.id);
      const saved = await manager.getRepository(Job).save(job);
      await manager.getRepository(AuditLog).insert({organizationId, actorId, actorType:'user',entityType:'job',entityId:id,
        source:'fleet',action:'cargo.confirmed',previousValue:previous ? {confirmationId:previous.id} : null,
        newValue:{confirmationId:saved.cargoConfirmation!.id,source,profileId:profile?.id ?? null,load,revision:saved.revision}});
      return this.withRoutingReadiness(saved);
    });
  }

  private requireCustomerScope(customer: Customer, actor?: Actor) {
    if (
      actor?.organizationId &&
      customer.organizationId &&
      customer.organizationId !== actor.organizationId
    ) {
      throw new BadRequestException(`Customer with ID ${customer.id} not found`);
    }
  }

  private withRoutingReadiness<T extends Job>(job: T): T {
    job.cargoVerified = hasConfirmedCargo(job);
    job.routingReadiness = evaluateJobRoutingReadiness({
      deliveryAddress: job.deliveryAddress,
      timeWindowStart: job.timeWindowStart,
      timeWindowEnd: job.timeWindowEnd,
      estimatedDuration: job.estimatedDuration,
      weight: job.weight,
      volume: job.volume,
      quantity: job.quantity,
      routingRequirements: job.routingRequirements,
    }) as JobRoutingReadiness;
    if (!job.cargoVerified) {
      const existing = job.routingReadiness;
      job.routingReadiness = { ...existing, status: 'missing_data', severity: 'blocked', routable: false,
        reasonCodes: [...existing.reasonCodes, 'CARGO_CONFIRMATION_REQUIRED'],
        summary: 'Draft only: confirm the cargo measurements or an approved fleet profile before dispatch.' };
    }
    return job;
  }

  private withRoutingReadinessList<T extends Job>(jobs: T[]): T[] {
    return jobs.map((job) => this.withRoutingReadiness(job));
  }

  async create(createJobDto: CreateJobDto, actor?: Actor): Promise<Job> {
    if (('assignedRouteId' in createJobDto && createJobDto.assignedRouteId) || (createJobDto.status && this.operationalCargoStatus(createJobDto.status))) {
      throw new ConflictException('Create unassigned work first; confirm cargo before operational assignment or dispatch.');
    }
    const scope = this.organizationWhere(actor);
    const now = new Date();
    const oneHourLater = new Date(now.getTime() + 60 * 60 * 1000);

    const rawStart = createJobDto.timeWindowStart || now.toISOString();
    const rawEnd = createJobDto.timeWindowEnd || oneHourLater.toISOString();

    const timeWindowStart = new Date(rawStart);
    const timeWindowEnd = new Date(rawEnd);

    if (Number.isNaN(timeWindowStart.getTime()) || Number.isNaN(timeWindowEnd.getTime())) {
      throw new BadRequestException('Invalid time window format');
    }

    // Validate time window: start must be before end
    if (timeWindowEnd <= timeWindowStart) {
      throw new BadRequestException(
        'Time window end must be after time window start',
      );
    }

    // Validate time window duration (e.g., minimum 30 minutes)
    const durationMinutes =
      (timeWindowEnd.getTime() - timeWindowStart.getTime()) / (1000 * 60);
    if (durationMinutes < 30) {
      throw new BadRequestException(
        'Time window must be at least 30 minutes',
      );
    }

    // Validate capacity constraints
    if (createJobDto.weight && createJobDto.weight > this.MAX_WEIGHT_KG) {
      throw new BadRequestException(
        `Weight exceeds maximum capacity of ${this.MAX_WEIGHT_KG} kg`,
      );
    }

    if (createJobDto.volume && createJobDto.volume > this.MAX_VOLUME_M3) {
      throw new BadRequestException(
        `Volume exceeds maximum capacity of ${this.MAX_VOLUME_M3} m³`,
      );
    }

    if (createJobDto.quantity && createJobDto.quantity > this.MAX_QUANTITY) {
      throw new BadRequestException(
        `Quantity exceeds maximum capacity of ${this.MAX_QUANTITY} items`,
      );
    }

    const linkedCustomer = createJobDto.customerId
      ? await this.customerRepository.findOne({
          where: { id: createJobDto.customerId, ...scope },
        })
      : null;

    if (createJobDto.customerId && !linkedCustomer) {
      throw new BadRequestException(
        `Customer with ID ${createJobDto.customerId} not found`,
      );
    }

    if (linkedCustomer) {
      this.requireCustomerScope(linkedCustomer, actor);
    }

    const resolvedCustomerName = createJobDto.customerName || linkedCustomer?.name;
    const resolvedCustomerPhone = createJobDto.customerPhone || linkedCustomer?.phone;
    const resolvedCustomerEmail = createJobDto.customerEmail || linkedCustomer?.email;
    const resolvedDeliveryAddress =
      createJobDto.deliveryAddress ||
      this.normalizeAddressString(createJobDto.deliveryAddressStructured) ||
      linkedCustomer?.defaultAddress;
    const resolvedPickupAddress =
      createJobDto.pickupAddress ||
      this.normalizeAddressString(createJobDto.pickupAddressStructured) ||
      '';

    if (!resolvedCustomerName || !resolvedDeliveryAddress) {
      throw new BadRequestException(
        'customerName and deliveryAddress are required',
      );
    }

    const [pickupLocation, deliveryLocation] = await Promise.all([
      this.resolveLocation(createJobDto.pickupLocation, resolvedPickupAddress),
      this.resolveLocation(createJobDto.deliveryLocation, resolvedDeliveryAddress),
    ]);
    const defaultRoutingRequirements = buildDefaultJobRoutingRequirements({
      routingRequirements: createJobDto.routingRequirements,
      customerName: resolvedCustomerName,
      priority: createJobDto.priority || JobPriority.NORMAL,
    });
    const routingRequirements = this.accessCodes?.protect(
      defaultRoutingRequirements,
    ) || defaultRoutingRequirements;

    // Create job with automatic "pending" status
    const job = this.jobRepository.create({
      ...createJobDto,
      ...scope,
      pickupAddressStructured: this.normalizeStructuredAddress(
        createJobDto.pickupAddressStructured,
      ),
      deliveryAddressStructured: this.normalizeStructuredAddress(
        createJobDto.deliveryAddressStructured,
      ),
      customerName: resolvedCustomerName,
      customerPhone: resolvedCustomerPhone,
      customerEmail: resolvedCustomerEmail,
      deliveryAddress: resolvedDeliveryAddress,
      pickupAddress: resolvedPickupAddress,
      pickupLocation,
      deliveryLocation,
      timeWindowStart,
      timeWindowEnd,
      routingRequirements,
      cargoConfirmation: null,
      signaturePolicy: null,
      status: this.normalizeLifecycleStatus(createJobDto.status || JobStatus.PENDING),
      priority: createJobDto.priority || JobPriority.NORMAL,
    });

    const savedJob = await this.withActiveJobWrite(scope.organizationId, async (manager) => {
      const saved = await manager.getRepository(Job).save(job);
      await this.stageJobWebhook(manager, saved, 'job.created');
      return saved;
    });

    // Add to BullMQ queue for processing
    await this.addToQueue(savedJob);
    this.logger.log(`Created job ${savedJob.id} and added to queue`);

    return this.withRoutingReadiness(savedJob);
  }

  async importJobs(items: CreateJobDto[], actor?: Actor): Promise<Job[]> {
    if (!Array.isArray(items) || items.length > MAX_JOBS_PER_IMPORT) {
      throw new BadRequestException(`Import accepts at most ${MAX_JOBS_PER_IMPORT} jobs`);
    }
    const created: Job[] = [];
    for (const item of items) {
      created.push(await this.create(item, actor));
    }
    this.audit?.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'job_import',
      entityId: created[0]?.id || 'empty-import',
      action: 'pilot.activation.jobs-imported',
      source: 'user',
      newValue: { requestedCount: items.length, createdCount: created.length },
      metadata: { organizationId: actor?.organizationId },
    });
    return created;
  }

  async findAll(
    status?: string,
    priority?: string,
    billingStatus?: string,
    startDate?: Date,
    endDate?: Date,
    actor?: Actor,
  ): Promise<Job[]> {
    const queryBuilder = this.jobRepository.createQueryBuilder('job');

    // Exclude archived jobs by default
    queryBuilder.andWhere('job.archived_at IS NULL');

    if (actor?.organizationId) {
      queryBuilder.andWhere('job.organization_id = :organizationId', {
        organizationId: actor.organizationId,
      });
    }

    if (status) {
      queryBuilder.andWhere('job.status = :status', { status });
    }

    if (priority) {
      queryBuilder.andWhere('job.priority = :priority', { priority });
    }

    if (billingStatus) {
      queryBuilder.andWhere('job.billing_status = :billingStatus', { billingStatus });
    }

    if (startDate) {
      queryBuilder.andWhere('job.start_date >= :startDate', { startDate });
    }

    if (endDate) {
      queryBuilder.andWhere('job.end_date <= :endDate', { endDate });
    }

    queryBuilder.orderBy('job.priority', 'DESC').addOrderBy('job.createdAt', 'ASC');

    return this.withRoutingReadinessList(await queryBuilder.getMany());
  }

  async findOne(id: string, actor?: Actor): Promise<Job> {
    const job = await this.jobRepository.findOne({
      where: { id, ...this.organizationWhere(actor) },
    });

    if (!job) {
      throw new NotFoundException(`Job with ID ${id} not found`);
    }

    return this.withRoutingReadiness(job);
  }

  async findByStatus(status: JobStatus, actor?: Actor): Promise<Job[]> {
    return this.withRoutingReadinessList(await this.jobRepository.find({
      where: { status, ...this.organizationWhere(actor) },
      order: { priority: 'DESC', createdAt: 'ASC' },
    }));
  }

  async findByPriority(priority: JobPriority, actor?: Actor): Promise<Job[]> {
    return this.withRoutingReadinessList(await this.jobRepository.find({
      where: { priority, ...this.organizationWhere(actor) },
      order: { createdAt: 'ASC' },
    }));
  }

  async findPending(actor?: Actor): Promise<Job[]> {
    return this.findByStatus(JobStatus.PENDING, actor);
  }

  async findByTimeWindow(start: Date, end: Date, actor?: Actor): Promise<Job[]> {
    const queryBuilder = this.jobRepository
      .createQueryBuilder('job')
      .where('job.time_window_start >= :start', { start })
      .andWhere('job.time_window_end <= :end', { end });

    if (actor?.organizationId) {
      queryBuilder.andWhere('job.organization_id = :organizationId', {
        organizationId: actor.organizationId,
      });
    }

    return this.withRoutingReadinessList(
      await queryBuilder.orderBy('job.time_window_start', 'ASC').getMany(),
    );
  }

  async update(id: string, updateJobDto: UpdateJobDto, actor?: Actor): Promise<Job> {
    if ('signaturePolicy' in updateJobDto) throw new BadRequestException('Use the signature policy action.');
    if ('cargoConfirmation' in updateJobDto || 'cargoVerified' in updateJobDto) {
      throw new BadRequestException('Use the cargo confirmation action.');
    }
    const job = await this.findOne(id, actor);
    const routingCriticalEdit = Object.keys(updateJobDto).some((key) =>
      ROUTING_CRITICAL_JOB_FIELDS.has(key as keyof UpdateJobDto),
    );
    const expectedRevision = updateJobDto.expectedRevision;
    if (routingCriticalEdit && !expectedRevision) {
      throw new BadRequestException(
        'expectedRevision is required for routing-critical job edits',
      );
    }
    if (
      routingCriticalEdit &&
      (this.normalizeLifecycleStatus(job.status) !== JobStatus.PENDING || job.assignedRouteId)
    ) {
      throw new ConflictException(
        'Routing-critical job edits require a pending, unassigned job; use planning or dispatch for assigned work',
      );
    }
    const { expectedRevision: _expectedRevision, ...updateFields } = updateJobDto;
    const safeUpdateDto: UpdateJobDto = { ...updateFields };
    // A scoped job lookup does not authorize caller-supplied related IDs.
    // Validate references before queue, geocoding, persistence or webhook effects.
    const scope = this.organizationWhere(actor);
    if (safeUpdateDto.customerId != null) {
      const customer = await this.customerRepository.findOne({
        where: { id: safeUpdateDto.customerId, ...scope },
      });
      if (!customer) {
        throw new BadRequestException('Customer is unavailable to this organization');
      }
    }
    if (safeUpdateDto.assignedRouteId != null) {
      const route = await this.jobRepository.manager.getRepository(Route).findOne({
        where: { id: safeUpdateDto.assignedRouteId, ...scope },
      });
      if (!route) {
        throw new BadRequestException('Route is unavailable to this organization');
      }
    }
    if (safeUpdateDto.routingRequirements) {
      const incomingSite = safeUpdateDto.routingRequirements.site as
        | (Record<string, unknown> & { accessCode?: string | null })
        | null
        | undefined;
      const existingSite = job.routingRequirements?.site as
        | Record<string, unknown>
        | null
        | undefined;
      if (
        !incomingSite?.accessCode?.trim() &&
        existingSite?.accessCodeEncrypted
      ) {
        safeUpdateDto.routingRequirements.site = {
          ...incomingSite,
          accessCodeConfigured: true,
          accessCodeEncrypted: existingSite.accessCodeEncrypted,
        };
      }
      safeUpdateDto.routingRequirements = this.accessCodes?.protect(
        safeUpdateDto.routingRequirements,
      ) || safeUpdateDto.routingRequirements;
    }

    if (safeUpdateDto.deliveryAddressStructured) {
      safeUpdateDto.deliveryAddressStructured = this.normalizeStructuredAddress(
        safeUpdateDto.deliveryAddressStructured,
      );
    }

    if (safeUpdateDto.pickupAddressStructured) {
      safeUpdateDto.pickupAddressStructured = this.normalizeStructuredAddress(
        safeUpdateDto.pickupAddressStructured,
      );
    }

    if (safeUpdateDto.deliveryAddressStructured && !safeUpdateDto.deliveryAddress) {
      const normalized = this.normalizeAddressString(
        safeUpdateDto.deliveryAddressStructured,
      );
      if (normalized) {
        safeUpdateDto.deliveryAddress = normalized;
      }
    }

    if (safeUpdateDto.pickupAddressStructured && !safeUpdateDto.pickupAddress) {
      const normalized = this.normalizeAddressString(
        safeUpdateDto.pickupAddressStructured,
      );
      if (normalized) {
        safeUpdateDto.pickupAddress = normalized;
      }
    }

    if (safeUpdateDto.pickupLocation !== undefined) {
      safeUpdateDto.pickupLocation = this.normalizeCoordinate(
        safeUpdateDto.pickupLocation,
      ) ?? null;
    } else if (
      safeUpdateDto.pickupAddress !== undefined && safeUpdateDto.pickupAddress !== job.pickupAddress
    ) {
      safeUpdateDto.pickupLocation = (await this.resolveLocation(undefined, safeUpdateDto.pickupAddress)) ?? null;
    }

    if (safeUpdateDto.deliveryLocation !== undefined) {
      safeUpdateDto.deliveryLocation = this.normalizeCoordinate(
        safeUpdateDto.deliveryLocation,
      ) ?? null;
    } else if (
      safeUpdateDto.deliveryAddress !== undefined && safeUpdateDto.deliveryAddress !== job.deliveryAddress
    ) {
      // TypeORM skips undefined updates. An unresolved address must not retain the old pin.
      safeUpdateDto.deliveryLocation = (await this.resolveLocation(undefined, safeUpdateDto.deliveryAddress)) ?? null;
    }

    if (safeUpdateDto.status) {
      const normalizedNextStatus = this.ensureValidStatusTransition(
        job.status,
        safeUpdateDto.status,
      );
      safeUpdateDto.status = normalizedNextStatus;
    }

    if (safeUpdateDto.status === JobStatus.ARCHIVED && !safeUpdateDto.archivedAt) {
      safeUpdateDto.archivedAt = new Date().toISOString();
    }

    if (
      safeUpdateDto.status === JobStatus.COMPLETED &&
      !safeUpdateDto.completedAt
    ) {
      safeUpdateDto.completedAt = new Date().toISOString();
    }

    // Validate time window if being updated
    if (safeUpdateDto.timeWindowStart || safeUpdateDto.timeWindowEnd) {
      const timeWindowStart = safeUpdateDto.timeWindowStart
        ? new Date(safeUpdateDto.timeWindowStart)
        : job.timeWindowStart;
      const timeWindowEnd = safeUpdateDto.timeWindowEnd
        ? new Date(safeUpdateDto.timeWindowEnd)
        : job.timeWindowEnd;

      if (timeWindowEnd <= timeWindowStart) {
        throw new BadRequestException(
          'Time window end must be after time window start',
        );
      }

      const durationMinutes =
        (timeWindowEnd.getTime() - timeWindowStart.getTime()) / (1000 * 60);
      if (durationMinutes < 30) {
        throw new BadRequestException(
          'Time window must be at least 30 minutes',
        );
      }
    }

    // Validate capacity constraints if being updated
    const newWeight = safeUpdateDto.weight ?? job.weight;
    if (newWeight && newWeight > this.MAX_WEIGHT_KG) {
      throw new BadRequestException(
        `Weight exceeds maximum capacity of ${this.MAX_WEIGHT_KG} kg`,
      );
    }

    const newVolume = safeUpdateDto.volume ?? job.volume;
    if (newVolume && newVolume > this.MAX_VOLUME_M3) {
      throw new BadRequestException(
        `Volume exceeds maximum capacity of ${this.MAX_VOLUME_M3} m³`,
      );
    }

    const newQuantity = safeUpdateDto.quantity ?? job.quantity;
    if (newQuantity && newQuantity > this.MAX_QUANTITY) {
      throw new BadRequestException(
        `Quantity exceeds maximum capacity of ${this.MAX_QUANTITY} items`,
      );
    }

    const { savedJob, previousStatus } = await this.withActiveJobWrite(scope.organizationId, async (manager) => {
      const current = await this.findJobForWrite(manager, id, scope.organizationId);
      const previousStatus = current.status;
      if (safeUpdateDto.status && this.operationalCargoStatus(safeUpdateDto.status) &&
          ['routingRequirements','weight','volume','quantity'].some(k => k in safeUpdateDto)) {
        throw new ConflictException('Save the cargo edit and confirm it before operational assignment.');
      }
      this.assertGenericJobRouteIntegrity(current, safeUpdateDto);
      const addressChanged =
        (safeUpdateDto.pickupAddress !== undefined && safeUpdateDto.pickupAddress !== current.pickupAddress) ||
        (safeUpdateDto.deliveryAddress !== undefined && safeUpdateDto.deliveryAddress !== current.deliveryAddress);
      if (safeUpdateDto.status) {
        safeUpdateDto.status = this.ensureValidStatusTransition(current.status, safeUpdateDto.status);
      }
      if (routingCriticalEdit) {
        if (this.normalizeLifecycleStatus(current.status) !== JobStatus.PENDING || current.assignedRouteId) {
          throw new ConflictException(
            'Routing-critical job edits require a pending, unassigned job; use planning or dispatch for assigned work',
          );
        }
        const result = await manager.getRepository(Job)
          .createQueryBuilder()
          .update(Job)
          .set({ ...safeUpdateDto, ...(addressChanged ? { signaturePolicy: null } : {}) } as any)
          .where('id = :id', { id })
          .andWhere('organization_id = :organizationId', scope)
          .andWhere('status IN (:...editableStatuses)', {
            editableStatuses: [JobStatus.PENDING, JobStatus.UNSCHEDULED],
          })
          .andWhere('assigned_route_id IS NULL')
          .andWhere('revision = :expectedRevision', { expectedRevision })
          .execute();
        if (result.affected !== 1) {
          throw new ConflictException(
            'Job changed after this draft was opened or is no longer pending and unassigned; refresh and review before saving',
          );
        }
        const savedJob = await this.findJobForWrite(manager, id, scope.organizationId);
        await this.stageJobWebhook(manager, savedJob, 'job.updated');
        return { savedJob, previousStatus };
      }
      Object.assign(current, safeUpdateDto);
      if (addressChanged) current.signaturePolicy = null;
      const savedJob = await manager.getRepository(Job).save(current);
      await this.stageJobWebhook(manager, savedJob, 'job.updated');
      return { savedJob, previousStatus };
    });

    // Queue effects happen only after the database write has succeeded.
    if (
      safeUpdateDto.status &&
      safeUpdateDto.status !== JobStatus.PENDING &&
      this.normalizeLifecycleStatus(previousStatus) === JobStatus.PENDING
    ) {
      await this.removeFromQueue(job.id);
    }
    if (
      safeUpdateDto.status === JobStatus.PENDING &&
      this.normalizeLifecycleStatus(previousStatus) !== JobStatus.PENDING
    ) {
      await this.addToQueue(savedJob);
    }
    return this.withRoutingReadiness(savedJob);
  }

  async remove(id: string, actor?: Actor): Promise<void> {
    const scope = this.organizationWhere(actor);
    const wasPending = await this.withActiveJobWrite(scope.organizationId, async (manager) => {
      const job = await this.findJobForWrite(manager, id, scope.organizationId);
      await manager.getRepository(Job).softRemove(job);
      return job.status === JobStatus.PENDING;
    });
    // The queue consumer rechecks database state; cleanup follows the durable
    // soft-delete so a queue error cannot leave an undeleted job behind.
    if (wasPending) await this.removeFromQueue(id);
  }

  async getStatistics(actor?: Actor) {
    const baseQuery = () => {
      const query = this.jobRepository.createQueryBuilder('job');
      if (actor?.organizationId) {
        query.andWhere('job.organization_id = :organizationId', {
          organizationId: actor.organizationId,
        });
      }
      return query;
    };

    const [byStatus, byPriority, total] = await Promise.all([
      baseQuery()
        .select('job.status', 'status')
        .addSelect('COUNT(*)', 'count')
        .groupBy('job.status')
        .getRawMany(),
      baseQuery()
        .select('job.priority', 'priority')
        .addSelect('COUNT(*)', 'count')
        .groupBy('job.priority')
        .getRawMany(),
      this.jobRepository.count({ where: this.organizationWhere(actor) as any }),
    ]);

    return {
      byStatus: byStatus.reduce(
        (acc, { status, count }) => ({ ...acc, [status]: parseInt(count) }),
        {},
      ),
      byPriority: byPriority.reduce(
        (acc, { priority, count }) => ({ ...acc, [priority]: parseInt(count) }),
        {},
      ),
      total,
    };
  }

  // BullMQ Queue Management
  async addToQueue(job: Job): Promise<void> {
    if (!this.jobQueue) {
      this.logger.debug(`Skipping queue add for job ${job.id} (Redis queue disabled)`);
      return;
    }

    await this.jobQueue.add(
      'process-job',
      {
        jobId: job.id,
        priority: job.priority,
        timeWindowStart: job.timeWindowStart,
        timeWindowEnd: job.timeWindowEnd,
      },
      {
        jobId: job.id,
        priority: this.getPriorityValue(job.priority),
        delay: this.calculateDelay(job.timeWindowStart),
      },
    );

    this.logger.debug(`Added job ${job.id} to queue with priority ${job.priority}`);
  }

  async removeFromQueue(jobId: string): Promise<void> {
    if (!this.jobQueue) {
      return;
    }

    const bullJob = await this.jobQueue.getJob(jobId);
    if (bullJob) {
      await bullJob.remove();
      this.logger.debug(`Removed job ${jobId} from queue`);
    }
  }

  async getQueueStatus(actor?: Actor) {
    const scope = actor ? this.organizationWhere(actor) : null;
    if (!this.jobQueue) {
      return {
        waiting: [],
        active: [],
        completed: [],
        failed: [],
        delayed: [],
        counts: {
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
        },
        queueEnabled: false,
      };
    }

    // Health probes need counts only, never operational queue payloads.
    if (!scope) {
      return {
        waiting: [], active: [], completed: [], failed: [], delayed: [],
        counts: await this.jobQueue.getJobCounts(),
        queueEnabled: true,
      };
    }
    const batches = await Promise.all([
      this.jobQueue.getWaiting(0, 99),
      this.jobQueue.getActive(0, 99),
      this.jobQueue.getCompleted(0, 99),
      this.jobQueue.getFailed(0, 99),
      this.jobQueue.getDelayed(0, 99),
    ]);
    const ids = [...new Set(batches.flat().map((entry) => entry.data?.jobId)
      .filter((id): id is string => typeof id === 'string'))];
    const owned = ids.length ? await this.jobRepository.find({
      where: { ...scope, id: In(ids) }, select: ['id'],
    }) : [];
    const ownedIds = new Set(owned.map((job) => job.id));
    const [waiting, active, completed, failed, delayed] = batches.map(
      (batch) => batch.filter((entry) => ownedIds.has(entry.data?.jobId)),
    );

    return {
      waiting: waiting.map(this.formatBullJob),
      active: active.map(this.formatBullJob),
      completed: completed.slice(0, 10).map(this.formatBullJob), // Last 10
      failed: failed.slice(0, 10).map(this.formatBullJob), // Last 10
      delayed: delayed.map(this.formatBullJob),
      counts: {
        waiting: waiting.length,
        active: active.length,
        completed: completed.length,
        failed: failed.length,
        delayed: delayed.length,
      },
      queueEnabled: true,
      sampled: true,
      sampleLimitPerState: 100,
    };
  }

  private formatBullJob(bullJob: any) {
    return {
      id: bullJob.id,
      data: bullJob.data,
      progress: bullJob.progress(),
      attemptsMade: bullJob.attemptsMade,
      processedOn: bullJob.processedOn,
      finishedOn: bullJob.finishedOn,
      timestamp: bullJob.timestamp,
    };
  }

  private getPriorityValue(priority: JobPriority): number {
    const priorityMap = {
      [JobPriority.URGENT]: 1,
      [JobPriority.HIGH]: 2,
      [JobPriority.NORMAL]: 3,
      [JobPriority.LOW]: 4,
    };
    return priorityMap[priority] || 3;
  }

  private calculateDelay(timeWindowStart: Date): number {
    const now = new Date();
    const start = new Date(timeWindowStart);
    const delayMs = start.getTime() - now.getTime();

    // If time window already started, no delay
    if (delayMs <= 0) {
      return 0;
    }

    // Start processing 30 minutes before time window
    return Math.max(0, delayMs - 30 * 60 * 1000);
  }

  // New workflow methods

  async updateBilling(id: string, updateBillingDto: UpdateBillingDto, actor?: Actor): Promise<Job> {
    const scope = this.organizationWhere(actor);
    return this.withActiveJobWrite(scope.organizationId, async (manager) => {
      const job = await this.findJobForWrite(manager, id, scope.organizationId);
      Object.assign(job, {
        billingStatus: updateBillingDto.billingStatus,
        billingAmount: updateBillingDto.billingAmount,
        billingNotes: updateBillingDto.billingNotes,
        invoiceRef: updateBillingDto.invoiceRef,
      });
      return manager.getRepository(Job).save(job);
    });
  }

  async updateLifecycle(id: string, updateLifecycleDto: UpdateLifecycleDto, actor?: Actor): Promise<Job> {
    const scope = this.organizationWhere(actor);
    return this.withActiveJobWrite(scope.organizationId, async (manager) => {
      const job = await this.findJobForWrite(manager, id, scope.organizationId);
      const nextStatus = this.ensureValidStatusTransition(job.status, updateLifecycleDto.status);
      this.assertGenericJobRouteIntegrity(job, { status: nextStatus });
      Object.assign(job, {
        status: nextStatus,
        startDate: updateLifecycleDto.startDate ? new Date(updateLifecycleDto.startDate) : job.startDate,
        endDate: updateLifecycleDto.endDate ? new Date(updateLifecycleDto.endDate) : job.endDate,
      });
      if (nextStatus === JobStatus.ARCHIVED) job.archivedAt = new Date();
      if (nextStatus === JobStatus.COMPLETED && !job.completedAt) job.completedAt = new Date();
      return manager.getRepository(Job).save(job);
    });
  }

  async cloneJob(id: string, actor?: Actor): Promise<Job> {
    const scope = this.organizationWhere(actor);
    return this.withActiveJobWrite(scope.organizationId, async (manager) => {
      const sourceJob = await this.findJobForWrite(manager, id, scope.organizationId);
      const clonedJob = manager.getRepository(Job).create({
        customerName: sourceJob.customerName,
        customerPhone: sourceJob.customerPhone,
        customerEmail: sourceJob.customerEmail,
        pickupAddress: sourceJob.pickupAddress,
        deliveryAddress: sourceJob.deliveryAddress,
        pickupAddressStructured: sourceJob.pickupAddressStructured,
        deliveryAddressStructured: sourceJob.deliveryAddressStructured,
        pickupLocation: sourceJob.pickupLocation,
        deliveryLocation: sourceJob.deliveryLocation,
        priority: sourceJob.priority,
        weight: sourceJob.weight,
        volume: sourceJob.volume,
        quantity: sourceJob.quantity,
        notes: sourceJob.notes,
        specialInstructions: sourceJob.specialInstructions,
        customerId: sourceJob.customerId,
        organizationId: sourceJob.organizationId,
        timeWindowStart: sourceJob.timeWindowStart,
        timeWindowEnd: sourceJob.timeWindowEnd,
        // Reset workflow fields
        status: JobStatus.UNSCHEDULED,
        startDate: undefined,
        endDate: undefined,
        billingStatus: BillingStatus.UNPAID,
        billingAmount: sourceJob.billingAmount,
        billingNotes: undefined,
        invoiceRef: undefined,
      });
      return manager.getRepository(Job).save(clonedJob);
    });
  }

  async findHistory(start: Date, end: Date, actor?: Actor): Promise<Job[]> {
    return this.jobRepository.find({
      where: [
        {
          startDate: Between(start, end),
          ...this.organizationWhere(actor),
        },
        {
          endDate: Between(start, end),
          ...this.organizationWhere(actor),
        },
      ],
      order: { startDate: 'ASC' },
    });
  }

  async findCustomerHistory(customerId: string, actor?: Actor): Promise<Job[]> {
    return this.jobRepository.find({
      where: { customerId, ...this.organizationWhere(actor) },
      order: { createdAt: 'DESC' },
    });
  }

  async findArchived(actor?: Actor): Promise<Job[]> {
    return this.jobRepository.find({
      where: { status: JobStatus.ARCHIVED, ...this.organizationWhere(actor) },
      order: { archivedAt: 'DESC' },
    });
  }

  async getCalendarData(
    start: Date,
    end: Date,
    resourceView?: string,
  ): Promise<any[]> {
    const queryBuilder = this.jobRepository
      .createQueryBuilder('job')
      .where('job.start_date IS NOT NULL')
      .andWhere('job.archived_at IS NULL')
      .andWhere(
        '(job.start_date BETWEEN :start AND :end OR job.end_date BETWEEN :start AND :end)',
        { start, end },
      );

    const jobs = await queryBuilder.getMany();

    // Format for FullCalendar
    return jobs.map((job) => ({
      id: job.id,
      title: job.customerName || 'Untitled Job',
      start: job.startDate,
      end: job.endDate,
      backgroundColor: this.getStatusColor(job.status),
      borderColor: this.getBillingBorderColor(job.billingStatus),
      extendedProps: {
        status: job.status,
        billingStatus: job.billingStatus,
        priority: job.priority,
        pickupAddress: job.pickupAddress,
        deliveryAddress: job.deliveryAddress,
        notes: job.notes,
        assignedRouteId: job.assignedRouteId,
      },
    }));
  }

  private getStatusColor(status: JobStatus): string {
    const colorMap = {
      [JobStatus.UNSCHEDULED]: '#9e9e9e',
      [JobStatus.SCHEDULED]: '#2196f3',
      [JobStatus.IN_PROGRESS]: '#ff9800',
      [JobStatus.COMPLETED]: '#4caf50',
      [JobStatus.ARCHIVED]: '#607d8b',
      [JobStatus.CANCELLED]: '#f44336',
      [JobStatus.FAILED]: '#d32f2f',
      [JobStatus.PENDING]: '#9e9e9e',
      [JobStatus.ASSIGNED]: '#2196f3',
    };
    return colorMap[status] || '#9e9e9e';
  }

  private getBillingBorderColor(billingStatus: string): string {
    return billingStatus === 'paid' ? '#4caf50' : '#f44336';
  }
}
