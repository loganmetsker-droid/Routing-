import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, FindOptionsWhere, In, LessThanOrEqual, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AuditService } from '../../common/audit/audit.service';
import { Route, RouteStatus, RouteWorkflowStatus } from './entities/route.entity';
import { RouteAssignment } from './entities/route-assignment.entity';
import { RouteRunStop } from './entities/route-run-stop.entity';
import { StopEvent } from './entities/stop-event.entity';
import { DispatchException } from './entities/dispatch-exception.entity';
import { exceptionTransitionEventType, transitionDispatchException } from './exception-lifecycle';
import { assertRouteResourcesAvailable } from '../planning/route-reservation';
import { routeEventTime } from './route-event-time';
import { ProofArtifact } from './entities/proof-artifact.entity';
import { proofDigest, proofScope, readCapture, replayCapture, reserveCapture, settleCapture } from './proof-capture-action';
import { ProofUploadIntent } from './entities/proof-upload-intent.entity';
import { RouteRunMessage, RouteRunMessageSenderRole } from './entities/route-run-message.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Telemetry } from '../tracking/entities/telemetry.entity';
import { latestPlausibleTelemetryTimestamp } from '../tracking/tracking.constants';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { assertOrganizationServiceActive } from '../organizations/service-access';
import { Job } from '../jobs/entities/job.entity';
import { JobStop } from '../jobs/entities/job-stop.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { PlatformService } from '../platform/platform.service';
import { ProofStorageService, type StoredProofFile } from './services/proof-storage.service';
import { resolveProofUploadMimeType } from '../../common/files/proof-file.util';
import { MAX_JWT_BEARER_TOKEN_LENGTH } from '../auth/strategies/jwt.strategy';
import type {
  DriverManifestResponse,
  DispatchReadiness,
  PresentedRouteRunStop,
  PublicTrackingResponse,
  RouteRunMessagesResponse,
  RouteRunsBoardResponse,
  RouteRunsDetailResponse,
  RouteRunsExceptionsResponse,
  RouteRunsListResponse,
  RouteRunShareLinkResponse,
  RouteRunStopProofsResponse,
  RouteRunStopTimelineResponse,
} from './dispatch.types';
import { NotificationDelivery } from '../notifications/entities/notification-delivery.entity';
import { AccessCodeCryptoService } from '../../common/security/access-code-crypto.service';
import { NoticeServiceVersionChangedError, PublicTrackingLifetimeService, TimedNoticeIneligibleError } from './services/public-tracking-lifetime.service';
import { assertRouteOperationallyVerified, hasVerifiedRoadNetworkRouteEvidence } from './route-quality';
import { cargoBlocker } from './operational-cargo';
import { signatureMismatch } from '../jobs/signature-policy';
import { coversPickups } from '../jobs/solved-pickups';
import { hasDrawableSignature } from './signature-proof';
import { reconcileRouteCompletion } from './route-completion';
import { PROOF_UPLOAD_OPTIONS } from '../../common/files/proof-upload-options';

type Actor = {
  userId?: string;
  organizationId?: string;
  roles?: string[];
  email?: string;
};

type DispatchRoutePayload = {
  note?: string | null;
};

type RouteWebhookEvent = {
  eventType: string;
  payload: Record<string, unknown>;
};

type UploadedProofFile = {
  originalname?: string;
  mimetype?: string;
  size?: number;
  buffer?: Buffer;
};

type ProofRequirement = 'required' | 'optional' | 'not_required';

type CompletionLocationEvidence = {
  status: 'within_range' | 'attention' | 'unavailable';
  thresholdMeters: number;
  varianceMeters: number | null;
  targetLocation: { lat: number; lng: number } | null;
  completionLocation: { lat: number; lng: number } | null;
  telemetryAt: string | null;
  reason: string | null;
};

function pairedStops(route: Route, jobId: string) {
  const inputs = route.routeData?.signatureInputs as Record<string, { pickup?: string; delivery: string }> | undefined;
  const input = inputs?.[jobId];
  return input?.pickup ? { pickup: input.pickup, delivery: input.delivery } : undefined;
}

const TERMINAL_STOP_STATUSES = new Set([
  'SERVICED',
  'FAILED',
  'RESCHEDULED',
  'SKIPPED',
]);
const COMPLETION_TELEMETRY_MAX_AGE_MS = 5 * 60 * 1000;
function distanceMeters(
  left: { lat: number; lng: number },
  right: { lat: number; lng: number },
) {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const earthRadiusMeters = 6_371_000;
  const latDelta = radians(right.lat - left.lat);
  const lngDelta = radians(right.lng - left.lng);
  const leftLat = radians(left.lat);
  const rightLat = radians(right.lat);
  const haversine =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos(leftLat) * Math.cos(rightLat) * Math.sin(lngDelta / 2) ** 2;
  return earthRadiusMeters * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

@Injectable()
export class RouteRunsService {
  private readonly logger = new Logger(RouteRunsService.name);

  constructor(
    @InjectRepository(Route)
    private readonly routes: Repository<Route>,
    @InjectRepository(RouteRunStop)
    private readonly routeRunStops: Repository<RouteRunStop>,
    @InjectRepository(RouteAssignment)
    private readonly routeAssignments: Repository<RouteAssignment>,
    @InjectRepository(StopEvent)
    private readonly stopEvents: Repository<StopEvent>,
    @InjectRepository(DispatchException)
    private readonly exceptions: Repository<DispatchException>,
    @InjectRepository(ProofArtifact)
    private readonly proofs: Repository<ProofArtifact>,
    private readonly audit: AuditService,
    @Optional()
    @InjectRepository(Driver)
    private readonly drivers?: Repository<Driver>,
    @Optional()
    @InjectRepository(Vehicle)
    private readonly vehicles?: Repository<Vehicle>,
    @Optional()
    @InjectRepository(Telemetry)
    private readonly telemetry?: Repository<Telemetry>,
    @Optional()
    @InjectRepository(Organization)
    private readonly organizations?: Repository<Organization>,
    @Optional()
    private readonly jwtService?: JwtService,
    @Optional()
    private readonly notificationsService?: NotificationsService,
    @Optional()
    private readonly platformService?: PlatformService,
    @Optional()
    @InjectRepository(RouteRunMessage)
    private readonly routeRunMessages?: Repository<RouteRunMessage>,
    @Optional()
    @InjectRepository(Job)
    private readonly jobs?: Repository<Job>,
    @Optional()
    @InjectRepository(JobStop)
    private readonly jobStops?: Repository<JobStop>,
    @Optional()
    private readonly proofStorage?: ProofStorageService,
    @Optional()
    private readonly accessCodes?: AccessCodeCryptoService,
    @Optional()
    private readonly publicTrackingLifetime?: PublicTrackingLifetimeService,
  ) {}

  private routeWhere(
    routeId: string,
    organizationId?: string,
  ): FindOptionsWhere<Route> {
    return organizationId ? { id: routeId, organizationId } : { id: routeId };
  }

  private routeListWhere(organizationId?: string): FindOptionsWhere<Route> {
    return organizationId ? { organizationId } : {};
  }

  private stopWhere(
    stopId: string,
    organizationId?: string,
  ): FindOptionsWhere<RouteRunStop> {
    return organizationId ? { id: stopId, organizationId } : { id: stopId };
  }

  private stopListWhere(
    routeId: string,
    organizationId?: string,
  ): FindOptionsWhere<RouteRunStop> {
    return organizationId ? { routeId, organizationId } : { routeId };
  }

  private exceptionRouteWhere(
    routeId: string,
    organizationId?: string,
  ): FindOptionsWhere<DispatchException> {
    return organizationId ? { routeId, organizationId } : { routeId };
  }

  private exceptionListWhere(
    organizationId?: string,
  ): FindOptionsWhere<DispatchException> {
    return organizationId ? { organizationId } : {};
  }

  private normalizeRoles(actor?: Actor) {
    return (actor?.roles ?? []).map((role) => String(role).trim().toUpperCase());
  }

  private isDriverOnlyActor(actor?: Actor) {
    const roles = this.normalizeRoles(actor);
    // VIEWER adds read access, not dispatcher authority. A mixed VIEWER+DRIVER
    // membership must still be bound to the actor's assigned driver record.
    return roles.includes('DRIVER') && !roles.some((role) => ['OWNER', 'ADMIN', 'DISPATCHER'].includes(role));
  }

  private canRevealAccessCodes(actor?: Actor) {
    const roles = this.normalizeRoles(actor);
    return roles.some((role) => ['OWNER', 'ADMIN', 'DISPATCHER'].includes(role)) ||
      this.isDriverOnlyActor(actor);
  }

  private getMessageSenderRole(actor?: Actor): RouteRunMessageSenderRole {
    return this.isDriverOnlyActor(actor) ? 'DRIVER' : 'DISPATCH';
  }

  private getMessagesRepository() {
    if (!this.routeRunMessages) {
      throw new BadRequestException('Route run messaging is unavailable');
    }
    return this.routeRunMessages;
  }

  private getUnreadMessages(messages: RouteRunMessage[], actor?: Actor) {
    const role = this.getMessageSenderRole(actor);
    if (role === 'DRIVER') {
      return messages.filter((message) => message.senderRole !== 'DRIVER' && !message.readByDriverAt);
    }
    return messages.filter((message) => message.senderRole === 'DRIVER' && !message.readByDispatchAt);
  }

  private normalizeStopLocation(
    value?: { lat?: number; lng?: number; latitude?: number; longitude?: number } | null,
  ) {
    if (!value) return null;
    const latitude = Number(value.latitude ?? value.lat);
    const longitude = Number(value.longitude ?? value.lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return null;
    }
    return { latitude, longitude };
  }

  private async getRouteVehicle(route: Route, manager?: EntityManager) {
    if (!this.vehicles || !route.vehicleId) {
      return null;
    }
    const vehicles = manager?.getRepository(Vehicle) || this.vehicles;

    if (route.organizationId) {
      const scoped = await vehicles.findOne({
        where: { id: route.vehicleId, organizationId: route.organizationId },
      });
      if (scoped) {
        return scoped;
      }

      const fallback = await vehicles.findOne({
        where: { id: route.vehicleId },
      });
      if (!fallback) {
        return null;
      }
      if (
        typeof fallback.organizationId === 'string' &&
        fallback.organizationId &&
        fallback.organizationId !== route.organizationId
      ) {
        return null;
      }
      return fallback;
    }

    return vehicles.findOne({
      where: { id: route.vehicleId },
    });
  }

  private getStopProofRequirements(stop: RouteRunStop): {
    signature: ProofRequirement;
    bol: ProofRequirement;
    documents: ProofRequirement;
  } {
    return {
      signature: stop.proofRequired ? 'required' : 'not_required',
      bol: 'optional',
      documents: 'optional',
    };
  }

  private getStopProofStatus(stop: RouteRunStop, proofs: ProofArtifact[]) {
    const proofType = (proof: ProofArtifact) => String(proof.type).toUpperCase();
    const signatureProof = proofs.find((proof) =>
      proofType(proof) === 'SIGNATURE' && hasDrawableSignature(proof.metadata));
    const bolProofs = proofs.filter((proof) => proofType(proof) === 'BOL');
    const documentProofs = proofs.filter((proof) => proofType(proof) === 'DOCUMENT');
    const bolSkipped = proofs.some(
      (proof) =>
        proofType(proof) === 'BOL_DECISION' &&
        proof.metadata &&
        proof.metadata.required === false,
    );
    const documentsSkipped = proofs.some(
      (proof) =>
        proofType(proof) === 'DOCUMENTS_DECISION' &&
        proof.metadata &&
        proof.metadata.required === false,
    );
    const capturedProofs = proofs.filter(
      (proof) => !['BOL_DECISION', 'DOCUMENTS_DECISION'].includes(proofType(proof)) &&
        (proofType(proof) !== 'SIGNATURE' || hasDrawableSignature(proof.metadata)),
    );
    const requirements = this.getStopProofRequirements(stop);
    const signatureComplete =
      requirements.signature !== 'required' || Boolean(signatureProof);
    const bolComplete = requirements.bol !== 'required' || bolProofs.length > 0;
    const documentsComplete =
      requirements.documents !== 'required' || documentProofs.length > 0;
    return {
      proofRequired: Boolean(stop.proofRequired),
      proofCaptured: capturedProofs.length > 0,
      signatureCaptured: Boolean(signatureProof),
      bolCaptured: bolProofs.length > 0,
      documentsCaptured: documentProofs.length > 0,
      bolSkipped,
      documentsSkipped,
      requiredProofComplete: signatureComplete && bolComplete && documentsComplete,
      proofCount: capturedProofs.length,
      capturedCount: capturedProofs.length,
      skippedCount: Number(bolSkipped) + Number(documentsSkipped),
      signatureProofId: signatureProof?.id || null,
      bolProofIds: bolProofs.map((proof) => proof.id),
      documentProofIds: documentProofs.map((proof) => proof.id),
    };
  }

  private parseProofMetadata(value: unknown) {
    if (!value) return {};
    if (typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    if (typeof value !== 'string') {
      throw new BadRequestException('Proof metadata must be a JSON object');
    }
    const trimmed = value.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      throw new BadRequestException('Proof metadata must be valid JSON');
    }
    throw new BadRequestException('Proof metadata must be a JSON object');
  }

  private getProofStorage() {
    if (!this.proofStorage) {
      throw new BadRequestException('Proof file storage is unavailable');
    }
    return this.proofStorage;
  }

  private async cleanupFailedStoredProof(
    stored: StoredProofFile,
    scope: { organizationId?: string | null; routeRunStopId: string },
    intentId?: string,
  ): Promise<void> {
    // A lost COMMIT response can mean the row exists even though transaction() threw.
    // Never remove storage until a primary database read confirms no reference.
    const keyHash = createHash('sha256').update(stored.uri).digest('hex');
    let referenced: ProofArtifact | null;
    try {
      referenced = await this.proofs.findOne({ where: { uri: stored.uri } });
    } catch {
      this.logger.error(`Proof cleanup needs operator review; object URI SHA-256 ${keyHash}; reference read unavailable`);
      throw new ServiceUnavailableException('Proof capture outcome requires operator review');
    }
    if (referenced) {
      this.logger.error(`Proof cleanup needs operator review; object URI SHA-256 ${keyHash}; database reference present`);
      throw new ServiceUnavailableException('Proof capture outcome requires operator review');
    }
    try {
      await this.getProofStorage().deleteProofFile(stored, scope);
    } catch {
      this.logger.error(`Proof cleanup needs operator review; object URI SHA-256 ${keyHash}; storage deletion unconfirmed`);
      throw new ServiceUnavailableException('Proof capture outcome requires operator review');
    }
    if (intentId) {
      try {
        const settled = await this.proofs.manager.getRepository(ProofUploadIntent).update(
          { id: intentId, status: 'pending' },
          { status: 'cleaned', settledAt: new Date() },
        );
        if (settled.affected !== 1) throw new Error('Proof intent was not pending');
      } catch {
        this.logger.error(`Proof cleanup needs operator review; object URI SHA-256 ${keyHash}; intent settlement unconfirmed`);
        throw new ServiceUnavailableException('Proof capture outcome requires operator review');
      }
    }
  }

  private async enrichStops(
    stops: RouteRunStop[],
    organizationId?: string | null,
    actor?: Actor,
    manager?: EntityManager,
  ): Promise<PresentedRouteRunStop[]> {
    if (!stops.length) return [];

    const jobIds = [...new Set(stops.map((stop) => stop.jobId).filter(Boolean))];
    const jobStopIds = [...new Set(stops.map((stop) => stop.jobStopId).filter(Boolean))];
    const stopIds = stops.map((stop) => stop.id);

    const [jobs, jobStops, proofs] = await Promise.all([
      this.jobs && jobIds.length
        ? (manager?.getRepository(Job) || this.jobs).find({
            where: organizationId
              ? { id: In(jobIds), organizationId }
              : { id: In(jobIds) },
          })
        : Promise.resolve([] as Job[]),
      this.jobStops && jobStopIds.length
        ? (manager?.getRepository(JobStop) || this.jobStops).find({
            where: organizationId
              ? { id: In(jobStopIds), organizationId }
              : { id: In(jobStopIds) },
          })
        : Promise.resolve([] as JobStop[]),
      stopIds.length
        ? (manager?.getRepository(ProofArtifact) || this.proofs).find({
            where: {
              routeRunStopId: In(stopIds),
              ...(organizationId ? { organizationId } : {}),
            },
          })
        : Promise.resolve([] as ProofArtifact[]),
    ]);

    const jobsById = new Map(jobs.map((job) => [job.id, job]));
    const jobStopsById = new Map(jobStops.map((stop) => [stop.id, stop]));
    const proofsByStop = proofs.reduce<Record<string, ProofArtifact[]>>((acc, proof) => {
      acc[proof.routeRunStopId] = [...(acc[proof.routeRunStopId] || []), proof];
      return acc;
    }, {});

    return stops.map((stop) => {
      const job = jobsById.get(stop.jobId);
      const jobStop = jobStopsById.get(stop.jobStopId);
      const siteRequirements = job?.routingRequirements?.site || {};
      const revealedAccessCode = this.canRevealAccessCodes(actor)
        ? this.accessCodes?.reveal(job?.routingRequirements) ||
          siteRequirements.accessCode ||
          null
        : null;
      const instructions = [
        jobStop?.notes,
        job?.specialInstructions,
        job?.notes,
        job?.routingRequirements?.handlingRequirement,
        job?.routingRequirements?.temperatureRequirement,
      ]
        .filter((item): item is string => Boolean(item && String(item).trim()))
        .map((item) => item.trim())
        .filter((item, index, all) => all.indexOf(item) === index)
        .join('\n');
      const location =
        this.normalizeStopLocation(jobStop?.location) ||
        this.normalizeStopLocation(job?.deliveryLocation) ||
        this.normalizeStopLocation(job?.pickupLocation);
      return {
        ...stop,
        presentation: {
          customerName: job?.customerName || null,
          customerPhone: job?.customerPhone || null,
          customerEmail: job?.customerEmail || null,
          address: jobStop?.address || job?.deliveryAddress || job?.pickupAddress || null,
          location,
          instructions: instructions || null,
          access:
            revealedAccessCode ||
            siteRequirements.accessNotes ||
            siteRequirements.gateInstructions
              ? {
                  code: revealedAccessCode,
                  codeRequired: Boolean(siteRequirements.accessCodeRequired),
                  notes: siteRequirements.accessNotes || null,
                  gateInstructions: siteRequirements.gateInstructions || null,
                }
              : null,
          handlingInstructions:
            job?.routingRequirements?.handlingRequirement || null,
          timeWindowStart:
            (jobStop?.timeWindowStart || job?.timeWindowStart)?.toISOString?.() || null,
          timeWindowEnd:
            (jobStop?.timeWindowEnd || job?.timeWindowEnd)?.toISOString?.() || null,
        },
        proofRequirements: this.getStopProofRequirements(stop),
        proofStatus: this.getStopProofStatus(stop, proofsByStop[stop.id] || []),
      };
    });
  }

  private async getRouteMessageSummary(routeId: string, actor?: Actor, manager?: EntityManager) {
    if (!this.routeRunMessages) {
      return { unreadCount: 0, lastMessageAt: null };
    }
    const messages = await (manager?.getRepository(RouteRunMessage) || this.routeRunMessages).find({
      where: actor?.organizationId
        ? { routeId, organizationId: actor.organizationId }
        : { routeId },
      order: { createdAt: 'ASC' },
    });
    return {
      unreadCount: this.getUnreadMessages(messages, actor).length,
      lastMessageAt: messages[messages.length - 1]?.createdAt?.toISOString?.() || null,
    };
  }

  private async assertRequiredProof(stop: RouteRunStop) {
    const requirements = this.getStopProofRequirements(stop);
    const proofs = await this.proofs.find({
      where: {
        routeRunStopId: stop.id,
        ...(stop.organizationId ? { organizationId: stop.organizationId } : {}),
      },
    });
    const status = this.getStopProofStatus(stop, proofs);
    const missing: string[] = [];
    if (requirements.signature === 'required' && !status.signatureCaptured) {
      missing.push('Signature');
    }
    if (requirements.bol === 'required' && !status.bolCaptured) {
      missing.push('BOL');
    }
    if (requirements.documents === 'required' && !status.documentsCaptured) {
      missing.push('Documents');
    }
    if (missing.length) {
      throw new BadRequestException(
        `${missing.join(', ')} proof is required before departing this stop`,
      );
    }
  }

  private async resolveActorDriver(actor?: Actor, manager?: EntityManager) {
    if (!this.isDriverOnlyActor(actor)) {
      return null;
    }
    if (!this.drivers || !actor?.email) {
      throw new BadRequestException('Driver context is unavailable for this workspace');
    }

    const driver = await (manager?.getRepository(Driver) || this.drivers).findOne({
      where: actor.organizationId
        ? { email: actor.email, organizationId: actor.organizationId }
        : { email: actor.email },
    });
    if (!driver) {
      throw new NotFoundException(`Driver record not found for ${actor.email}`);
    }
    return driver;
  }

  private async getRoute(routeId: string, organizationId?: string, manager?: EntityManager) {
    const route = await (manager?.getRepository(Route) || this.routes).findOne({
      where: this.routeWhere(routeId, organizationId),
      ...(manager ? { lock: { mode: 'pessimistic_read' as const } } : {}),
    });
    if (!route) throw new NotFoundException(`Route run not found: ${routeId}`);
    return route;
  }

  private async getAccessibleRoute(routeId: string, actor?: Actor, manager?: EntityManager) {
    const route = await this.getRoute(routeId, actor?.organizationId, manager);
    const driver = await this.resolveActorDriver(actor, manager);
    if (driver && route.driverId !== driver.id) {
      throw new NotFoundException(`Route run not found: ${routeId}`);
    }
    return route;
  }

  /** Keep sensitive customer reads ordered with service suspension. */
  private async withActiveCustomerRead<T>(actor: Actor | undefined, read: (manager: EntityManager) => Promise<T>): Promise<T> {
    const organizationId = actor?.organizationId;
    if (!organizationId) throw new UnauthorizedException('Customer service is unavailable');
    return this.routes.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new UnauthorizedException('Customer service is unavailable');
      await assertOrganizationServiceActive(manager, organizationId);
      return read(manager);
    });
  }

  /** A driver's assignment must remain current until sensitive route data is materialized. */
  private async withActiveRouteRead<T>(
    routeId: string,
    actor: Actor | undefined,
    read: (route: Route, manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.withActiveCustomerRead(actor, async (manager) => {
      const route = await this.getAccessibleRoute(routeId, actor, manager);
      return read(route, manager);
    });
  }

  private async withActiveStopRead<T>(
    stopId: string,
    actor: Actor | undefined,
    read: (stop: RouteRunStop, manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    const visible = await this.routeRunStops.findOne({
      where: this.stopWhere(stopId, actor?.organizationId),
    });
    if (!visible) throw new NotFoundException(`Route run stop not found: ${stopId}`);
    return this.withActiveRouteRead(visible.routeId, actor, async (route, manager) => {
      const stop = await manager.getRepository(RouteRunStop).findOne({
        where: { id: stopId, routeId: route.id, organizationId: route.organizationId },
      });
      if (!stop) throw new NotFoundException(`Route run stop not found: ${stopId}`);
      return read(stop, manager);
    });
  }

  /** Serialize service-off with route-run dispatch/start before any external effects. */
  private async transitionActiveRoute(
    routeId: string,
    actor: Actor | undefined,
    transition: (route: Route, manager: EntityManager) => Promise<void> | void,
    webhook?: (route: Route) => RouteWebhookEvent,
  ) {
    const visible = await this.getAccessibleRoute(routeId, actor);
    if (!visible.organizationId) throw new UnauthorizedException('Customer service is unavailable');
    return this.routes.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: visible.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new UnauthorizedException('Customer service is unavailable');
      const serviceAccessVersion = await assertOrganizationServiceActive(manager, visible.organizationId);
      const route = await manager.getRepository(Route).findOne({
        where: { id: routeId, organizationId: visible.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!route) throw new NotFoundException(`Route run not found: ${routeId}`);
      const driver = await this.resolveActorDriver(actor, manager);
      if (driver && route.driverId !== driver.id) {
        throw new NotFoundException(`Route run not found: ${routeId}`);
      }
      await transition(route, manager);
      const saved = await manager.getRepository(Route).save(route);
      if (webhook) {
        const event = webhook(saved);
        await this.stageWebhookEvent(manager, saved.organizationId, event.eventType, event.payload);
      }
      return { route: saved, serviceAccessVersion };
    });
  }

  /** Commit route-scoped writes only while the customer remains active. */
  private async withActiveRouteMutation<T>(
    routeId: string,
    actor: Actor | undefined,
    mutate: (route: Route, manager: EntityManager, serviceAccessVersion: number) => Promise<T>,
  ): Promise<T> {
    const visible = await this.getAccessibleRoute(routeId, actor);
    if (!visible.organizationId) throw new UnauthorizedException('Customer service is unavailable');
    return this.routes.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: visible.organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new UnauthorizedException('Customer service is unavailable');
      const serviceAccessVersion = await assertOrganizationServiceActive(manager, visible.organizationId);
      const route = await manager.getRepository(Route).findOne({
        where: { id: routeId, organizationId: visible.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!route) throw new NotFoundException(`Route run not found: ${routeId}`);
      const driver = await this.resolveActorDriver(actor);
      if (driver && route.driverId !== driver.id) {
        throw new NotFoundException(`Route run not found: ${routeId}`);
      }
      return mutate(route, manager, serviceAccessVersion);
    });
  }

  private async getStop(stopId: string, actor?: Actor, manager?: EntityManager) {
    const stop = await (manager?.getRepository(RouteRunStop) || this.routeRunStops).findOne({
      where: this.stopWhere(stopId, actor?.organizationId),
    });
    if (!stop) throw new NotFoundException(`Route run stop not found: ${stopId}`);
    const route = await this.getAccessibleRoute(stop.routeId, actor, manager);
    if (route.id !== stop.routeId) {
      throw new NotFoundException(`Route run stop not found: ${stopId}`);
    }
    return stop;
  }

  /** Keep stop, event, and exception writes behind the same service-off lock. */
  private async withActiveStopMutation<T>(
    stopId: string,
    actor: Actor | undefined,
    mutate: (stop: RouteRunStop, manager: EntityManager, route: Route, serviceAccessVersion: number) => Promise<T>,
  ): Promise<T> {
    const visible = await this.getStop(stopId, actor);
    if (!visible.organizationId) throw new UnauthorizedException('Customer service is unavailable');
    return this.routes.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: visible.organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new UnauthorizedException('Customer service is unavailable');
      const serviceAccessVersion = await assertOrganizationServiceActive(manager, visible.organizationId);
      const route = await manager.getRepository(Route).findOne({
        where: { id: visible.routeId, organizationId: visible.organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!route) throw new NotFoundException(`Route run stop not found: ${stopId}`);
      if (route.status === RouteStatus.COMPLETED || route.status === RouteStatus.CANCELLED) {
        throw new BadRequestException(`Route is no longer active: ${route.status}`);
      }
      const driver = await this.resolveActorDriver(actor);
      if (driver && route.driverId !== driver.id) {
        throw new NotFoundException(`Route run stop not found: ${stopId}`);
      }
      const stop = await manager.getRepository(RouteRunStop).findOne({
        where: { id: stopId, routeId: route.id, organizationId: visible.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!stop) throw new NotFoundException(`Route run stop not found: ${stopId}`);
      return mutate(stop, manager, route, serviceAccessVersion);
    });
  }

  private isOutstandingStop(stop: RouteRunStop) {
    return !['SKIPPED', 'FAILED', 'RESCHEDULED', 'SERVICED'].includes(stop.status);
  }

  private cargoJobIds(route: Route, stops: RouteRunStop[]) {
    // Removed jobs retain a SKIPPED stop for audit. Only outstanding stops
    // participate in the operational cargo gate alongside the active manifest.
    return [...new Set([...(route.jobIds || []), ...stops.filter((stop) => this.isOutstandingStop(stop)).map((stop) => stop.jobId)])];
  }

  private async loadCargoJobs(
    routes: Route[], stopsByRoute: Record<string, RouteRunStop[]>, manager?: EntityManager, lock = false,
  ) {
    const idsByOrganization = new Map<string, Set<string>>();
    for (const route of routes) {
      if (!route.organizationId) continue;
      const ids = idsByOrganization.get(route.organizationId) || new Set<string>();
      for (const id of this.cargoJobIds(route, stopsByRoute[route.id] || [])) {
        if (id) ids.add(id);
      }
      if (ids.size) idsByOrganization.set(route.organizationId, ids);
    }
    const where = [...idsByOrganization].map(([organizationId, ids]) => ({ organizationId, id: In([...ids]) }));
    if (!where.length) return new Map<string, Job>();
    const repo = manager?.getRepository(Job) || this.jobs;
    const jobs = repo ? await repo.find({ where: where.length === 1 ? where[0] : where,
      order: { id: 'ASC' }, ...(lock ? { lock: { mode: 'pessimistic_read' as const } } : {}) }) : [];
    return new Map(jobs.map((job) => [job.id, job]));
  }

  private buildDispatchReadiness(
    route: Route,
    stops: RouteRunStop[],
    exceptions: DispatchException[],
    cargoJobs: Map<string, Job>,
  ): DispatchReadiness {
    const blockers: DispatchReadiness['blockers'] = [];
    const routeId = route.id;
    const routeStatus = String(route.status || '').toLowerCase();

    if (['in_progress', 'completed', 'cancelled'].includes(routeStatus)) {
      blockers.push({
        code: 'ROUTE_NOT_EDITABLE',
        message: 'Only planned or ready routes can be sent to a driver.',
        severity: 'blocking',
        routeId,
      });
    }

    if (!hasVerifiedRoadNetworkRouteEvidence(route.routeData)) {
      blockers.push({
        code: 'ROUTE_QUALITY_NOT_DISPATCHABLE',
        message: 'A verified road-network result is required before sending this route to a driver.',
        severity: 'blocking',
        routeId,
      });
    }

    if (!route.driverId) {
      blockers.push({
        code: 'MISSING_DRIVER',
        message: 'Assign a driver before dispatch.',
        severity: 'blocking',
        routeId,
      });
    }

    if (!route.vehicleId) {
      blockers.push({
        code: 'MISSING_VEHICLE',
        message: 'Assign a vehicle before dispatch.',
        severity: 'blocking',
        routeId,
      });
    }

    if (!stops.some((stop) => this.isOutstandingStop(stop))) {
      blockers.push({
        code: 'NO_STOPS',
        message: 'Add at least one stop before dispatch.',
        severity: 'blocking',
        routeId,
      });
    }

    const manifest = new Set(route.jobIds || []);
    const activeStops = stops.filter(stop => this.isOutstandingStop(stop));
    const activeJobs = new Set(activeStops.map(stop => stop.jobId));
    const cargoIds = this.cargoJobIds(route, stops);
    const laneJobs = cargoIds.flatMap(id => cargoJobs.get(id) ?? []);
    if (!coversPickups(laneJobs, activeStops,
        route.routeData?.solvedStopIds, route.routeData?.signatureInputs)) {
      blockers.push({ code: 'PICKUP_SOLVE_REQUIRED', severity: 'blocking', routeId,
        message: 'Reoptimize pickup and delivery together in Planning before dispatch.' });
    }
    for (const id of cargoIds) {
      if (!manifest.has(id) || !activeJobs.has(id)) {
        blockers.push({ code: 'ROUTE_STOP_JOB_SET_CHANGED',
          message: 'Review the active stop manifest before dispatch.', jobId: id, severity: 'blocking', routeId });
      }
      const job = cargoJobs.get(id);
      const cargo = cargoBlocker(job && job.organizationId === route.organizationId ? job : undefined,
        route.routeData?.cargoInputs);
      if (cargo) blockers.push({ ...cargo, jobId: id, severity: 'blocking', routeId });
      if (job && signatureMismatch(job, route.routeData?.signatureInputs, activeStops)) {
        blockers.push({ code: 'SIGNATURE_REVIEW_REQUIRED', jobId: id, severity: 'blocking', routeId,
          message: 'Stop signatures changed. Review the job and replan before dispatch.' });
      }
    }

    exceptions
      .filter((exception) => String(exception.status || '').toUpperCase() === 'OPEN')
      .forEach((exception) => {
        blockers.push({
          code: 'OPEN_EXCEPTION',
          message: `${exception.code}: ${exception.message}`,
          severity: 'blocking',
          routeId,
          exceptionId: exception.id,
        });
      });

    return {
      ready: blockers.length === 0,
      blockers,
    };
  }

  private async getDispatchReadiness(route: Route, actor: Actor | undefined, manager: EntityManager) {
    // Dispatch/start already hold the organization and route locks. Read their
    // blockers through the same transaction so a one-connection pool cannot
    // deadlock waiting for another checkout and the decision sees one state.
    const stops = await manager.getRepository(RouteRunStop).find({
      where: this.stopListWhere(route.id, route.organizationId || actor?.organizationId),
    });
    const exceptions = await manager.getRepository(DispatchException).find({
      where: this.exceptionRouteWhere(route.id, route.organizationId || actor?.organizationId),
    });

    const jobs = await this.loadCargoJobs([route], { [route.id]: stops }, manager, true);
    const readiness = this.buildDispatchReadiness(route, stops, exceptions, jobs);
    if (route.driverId) {
      const organizationId = route.organizationId || actor?.organizationId;
      const driver = organizationId
        ? await manager.getRepository(Driver).findOne({
            where: { id: route.driverId, organizationId },
          })
        : null;
      if (!driver || driver.employmentStatus !== 'active') {
        readiness.blockers.push({
          code: 'DRIVER_UNAVAILABLE',
          message: 'Assign an active driver from this organization before dispatch.',
          severity: 'blocking',
          routeId: route.id,
        });
      }
    }
    if (route.vehicleId) {
      const organizationId = route.organizationId || actor?.organizationId;
      const vehicle = organizationId
        ? await manager.getRepository(Vehicle).findOne({
            where: { id: route.vehicleId, organizationId },
          })
        : null;
      if (!vehicle) {
        readiness.blockers.push({
          code: 'VEHICLE_UNAVAILABLE',
          message: 'Assign a vehicle from this organization before dispatch.',
          severity: 'blocking',
          routeId: route.id,
        });
      }
    }
    readiness.ready = readiness.blockers.length === 0;
    return readiness;
  }

  private getTrackingBaseUrl() {
    return (process.env.FRONTEND_URL || 'http://127.0.0.1:5184').replace(/\/+$/, '');
  }

  private getTrackingExpiry() {
    return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  }

  private async issueTrackingLinkWithRecipients(
    route: Route,
    actor?: Actor,
    options: { automaticTimedNotice?: boolean; expectedServiceAccessVersion?: number } = {},
  ): Promise<{ tracking: RouteRunShareLinkResponse; recipientJobIds: string[]; serviceAccessVersion: number }> {
    if (!this.jwtService) {
      throw new BadRequestException('JWT signing is unavailable');
    }

    const expiresAt = this.getTrackingExpiry();
    const organizationId = route.organizationId || actor?.organizationId;
    if (!this.publicTrackingLifetime || !organizationId) throw new BadRequestException('Tracking persistence is unavailable');
    const { link, recipientJobIds, serviceAccessVersion } = await this.publicTrackingLifetime.issue(route.id, organizationId, expiresAt,
      (current, live) => this.presentPublicTracking(current, Math.floor(expiresAt.getTime() / 1000), live),
      options);
    const token = await this.jwtService.signAsync(
      {
        kind: 'public-tracking',
        linkId: link.id,
        routeId: route.id,
        organizationId: route.organizationId || actor?.organizationId || null,
      },
      {
        expiresIn: '7d',
      },
    );

    return {
      tracking: {
        ok: true,
        token,
        url: `${this.getTrackingBaseUrl()}/track/${token}`,
        expiresAt: expiresAt.toISOString(),
      },
      recipientJobIds,
      serviceAccessVersion,
    };
  }

  private async issueTrackingLink(route: Route, actor?: Actor): Promise<RouteRunShareLinkResponse> {
    return (await this.issueTrackingLinkWithRecipients(route, actor)).tracking;
  }

  private async stageWebhookEvent(
    manager: EntityManager,
    organizationId: string | null | undefined,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
    if (!this.platformService || !organizationId) return;
    await this.platformService.dispatchWebhookEvent({
      organizationId,
      eventType,
      payload,
    }, manager);
  }

  private async notifyRouteJobs(
    route: Route,
    eventType:
      | 'assignment'
      | 'en_route'
      | 'arriving_soon'
      | 'delivered'
      | 'failed_delivery'
      | 'exception'
      | 'eta_updated',
    options: {
      routeRunStopId?: string | null;
      jobId?: string | null;
      reason?: string | null;
      eta?: string | null;
      automaticTimedNotice?: boolean;
      expectedServiceAccessVersion?: number;
    } = {},
    actor?: Actor,
  ) {
    if (!this.notificationsService) {
      return;
    }
    if (!options.automaticTimedNotice && options.expectedServiceAccessVersion === undefined) {
      throw new Error('Route action notification requires its committed service access version');
    }

    let issued: Awaited<ReturnType<RouteRunsService['issueTrackingLinkWithRecipients']>>;
    try {
      issued = await this.issueTrackingLinkWithRecipients(route, actor,
        options.automaticTimedNotice
          ? { automaticTimedNotice: true }
          : { expectedServiceAccessVersion: options.expectedServiceAccessVersion });
    } catch (error) {
      // The action committed before suspension/reactivation; do not create a
      // new link or resurrect its queued notice in the later service epoch.
      if (error instanceof NoticeServiceVersionChangedError) return;
      throw error;
    }
    const { tracking, recipientJobIds, serviceAccessVersion } = issued;
    const jobIds = options.jobId
      ? recipientJobIds.includes(options.jobId) ? [options.jobId] : []
      : recipientJobIds.filter(Boolean);

    await Promise.all(
      jobIds.map((jobId) =>
        this.notificationsService!.notifyCustomer({
          organizationId: route.organizationId || actor?.organizationId || null,
          routeId: route.id,
          routeRunStopId: options.routeRunStopId || null,
          jobId,
          eventType,
          trackingUrl: tracking.url,
          expectedServiceAccessVersion: options.automaticTimedNotice
            ? serviceAccessVersion : options.expectedServiceAccessVersion,
          eta:
            options.eta ||
            (route.eta instanceof Date
              ? route.eta.toISOString()
              : route.eta || null),
          reason: options.reason || null,
        }),
      ),
    );
  }

  private getLatestTelemetryForVehicle(
    vehicleId?: string | null,
    organizationId?: string | null,
  ) {
    if (!this.telemetry || !vehicleId || !organizationId) {
      return Promise.resolve(null);
    }

    return this.telemetry.findOne({
      where: {
        vehicleId,
        vehicle: { organizationId },
        timestamp: LessThanOrEqual(latestPlausibleTelemetryTimestamp()),
      },
      order: { timestamp: 'DESC' },
      relations: { vehicle: true },
    });
  }

  private async getCompletionLocationEvidence(
    stop: RouteRunStop,
    route: Route,
    completedAt = new Date(),
  ): Promise<CompletionLocationEvidence> {
    const policy = this.notificationsService
      ? await this.notificationsService.getCustomerNotificationPolicy(
          route.organizationId || stop.organizationId,
        )
      : null;
    const thresholdMeters = policy?.completionVarianceThresholdMeters || 250;
    if (!this.jobStops) {
      return {
        status: 'unavailable',
        thresholdMeters,
        varianceMeters: null,
        targetLocation: null,
        completionLocation: null,
        telemetryAt: null,
        reason: 'Job-stop locations are unavailable',
      };
    }
    const organizationId = route.organizationId || stop.organizationId || undefined;
    const targetStop = await this.jobStops.findOne({
      where: organizationId
        ? { id: stop.jobStopId, organizationId }
        : { id: stop.jobStopId },
    });
    const targetLocation = this.normalizeStopLocation(targetStop?.location);
    if (!targetLocation) {
      return {
        status: 'unavailable',
        thresholdMeters,
        varianceMeters: null,
        targetLocation: null,
        completionLocation: null,
        telemetryAt: null,
        reason: 'The planned stop does not have verified coordinates',
      };
    }
    const telemetry = await this.getLatestTelemetryForVehicle(
      route.vehicleId,
      organizationId,
    );
    const completionLocation = this.normalizeStopLocation(telemetry?.location);
    const telemetryAt = telemetry?.timestamp ? new Date(telemetry.timestamp) : null;
    if (!completionLocation || !telemetryAt) {
      return {
        status: 'unavailable',
        thresholdMeters,
        varianceMeters: null,
        targetLocation: { lat: targetLocation.latitude, lng: targetLocation.longitude },
        completionLocation: null,
        telemetryAt: null,
        reason: 'No vehicle telemetry was available at completion',
      };
    }
    if (Math.abs(completedAt.getTime() - telemetryAt.getTime()) > COMPLETION_TELEMETRY_MAX_AGE_MS) {
      return {
        status: 'unavailable',
        thresholdMeters,
        varianceMeters: null,
        targetLocation: { lat: targetLocation.latitude, lng: targetLocation.longitude },
        completionLocation: { lat: completionLocation.latitude, lng: completionLocation.longitude },
        telemetryAt: telemetryAt.toISOString(),
        reason: 'Vehicle telemetry was older than five minutes at completion',
      };
    }
    const varianceMeters = Math.round(distanceMeters(
      { lat: targetLocation.latitude, lng: targetLocation.longitude },
      { lat: completionLocation.latitude, lng: completionLocation.longitude },
    ));
    return {
      status: varianceMeters > thresholdMeters ? 'attention' : 'within_range',
      thresholdMeters,
      varianceMeters,
      targetLocation: { lat: targetLocation.latitude, lng: targetLocation.longitude },
      completionLocation: { lat: completionLocation.latitude, lng: completionLocation.longitude },
      telemetryAt: telemetryAt.toISOString(),
      reason: null,
    };
  }

  private async processRouteTimedNotifications(route: Route, now = new Date()) {
    if (!this.notificationsService || !route.organizationId) return 0;
    // Read service state while holding the same organization lock as staff
    // suspension. The automatic scheduler cannot revive old routes or create
    // fresh tracking links for notices deferred through reactivation.
    const eligible = await this.routes.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: route.organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!organization) return false;
      const access = await manager.getRepository(OrganizationServiceAccess).findOne({
        where: { organizationId: route.organizationId },
      });
      if (!access) return true;
      if (access.status !== 'active') return false;
      if (access.version === 0) return true;
      const routeCreatedAt = new Date(route.createdAt).getTime();
      const reactivatedAt = new Date(access.changedAt).getTime();
      return Number.isFinite(routeCreatedAt) && Number.isFinite(reactivatedAt) &&
        routeCreatedAt > reactivatedAt;
    });
    if (!eligible) return 0;
    const policy = await this.notificationsService.getCustomerNotificationPolicy(
      route.organizationId,
    );
    if (!policy.onTheWayEnabled) return 0;
    const stops = await this.routeRunStops.find({
      where: { routeId: route.id, organizationId: route.organizationId },
      order: { stopSequence: 'ASC' },
    });
    let created = 0;
    for (const [index, stop] of stops.entries()) {
      if (TERMINAL_STOP_STATUSES.has(stop.status) || !stop.plannedArrival) continue;
      const pair = pairedStops(route, stop.jobId);
      if (pair && (stop.jobStopId !== pair.delivery || !stops.slice(0, index).some(previous =>
        previous.jobId === stop.jobId && previous.jobStopId === pair.pickup && previous.status === 'SERVICED'))) continue;
      const minutesUntilArrival =
        (new Date(stop.plannedArrival).getTime() - now.getTime()) / 60_000;
      if (minutesUntilArrival > policy.onTheWayMinutesBefore) continue;
      if (
        policy.onTheWayRequirePreviousCompletion &&
        stops.slice(0, index).some((previous) => !TERMINAL_STOP_STATUSES.has(previous.status))
      ) {
        continue;
      }
      try {
        await this.notifyRouteJobs(
          route,
          'en_route',
          {
            routeRunStopId: stop.id,
            jobId: stop.jobId,
            eta: new Date(stop.plannedArrival).toISOString(),
            automaticTimedNotice: true,
          },
        );
      } catch (error) {
        if (error instanceof TimedNoticeIneligibleError) return created;
        throw error;
      }
      created += 1;
      if (policy.onTheWayRequirePreviousCompletion) break;
    }
    return created;
  }

  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'customer-on-the-way-notifications',
    timeZone: 'UTC',
  })
  async processTimedCustomerNotifications(now = new Date()) {
    if (!this.notificationsService) return { processedRoutes: 0, eligibleStops: 0 };
    const routes = await this.routes.find({
      where: { status: RouteStatus.IN_PROGRESS },
      order: { plannedStart: 'ASC' },
    });
    let eligibleStops = 0;
    for (const route of routes) {
      try {
        eligibleStops += await this.processRouteTimedNotifications(route, now);
      } catch (error) {
        // A provider failure or an organization changing service state must
        // not prevent later active tenants from receiving their own notices.
        this.logger.warn(`Timed notification skipped for route ${route.id}: ${error instanceof Error ? error.name : 'unknown error'}`);
      }
    }
    return { processedRoutes: routes.length, eligibleStops };
  }

  private async withBoardProofStatus(stops: RouteRunStop[], organizationId: string) {
    const scoped = stops.filter(stop => stop.organizationId === organizationId);
    if (!scoped.length) return scoped;
    const byStop = new Map<string, ProofArtifact[]>();
    // Bound the query parameters, and do not load proof files or storage URIs.
    for (let i = 0; i < scoped.length; i += 500) {
      const proofs = await this.proofs.find({
        where: { organizationId, routeRunStopId: In(scoped.slice(i, i + 500).map(stop => stop.id)) },
        select: { id: true, routeRunStopId: true, type: true, metadata: true },
      });
      for (const proof of proofs) {
        const list = byStop.get(proof.routeRunStopId) ?? [];
        list.push(proof);
        byStop.set(proof.routeRunStopId, list);
      }
    }
    return scoped.map(stop => {
      const status = this.getStopProofStatus(stop, byStop.get(stop.id) ?? []);
      // Use the detail validator, but keep proof identifiers and content out of the board.
      return { ...stop, proofStatus: {
        proofRequired: status.proofRequired, requiredProofComplete: status.requiredProofComplete,
        proofCaptured: status.proofCaptured, signatureCaptured: status.signatureCaptured,
        bolCaptured: status.bolCaptured, documentsCaptured: status.documentsCaptured,
        bolSkipped: status.bolSkipped, documentsSkipped: status.documentsSkipped,
        proofCount: status.proofCount, capturedCount: status.capturedCount, skippedCount: status.skippedCount,
      } };
    });
  }

  async board(actor?: Actor, includeProofStatus = false): Promise<RouteRunsBoardResponse> {
    const organizationId = actor?.organizationId;
    const routes = await this.routes.find({
      where: this.routeListWhere(organizationId),
      order: { createdAt: 'DESC' },
    });
    const routeIds = routes.map((route) => route.id);
    const stops = routeIds.length
      ? await this.routeRunStops.find({ where: { routeId: In(routeIds) } })
      : [];
    const exceptions = routeIds.length
      ? await this.exceptions.find({
          where: { routeId: In(routeIds), status: 'OPEN' },
        })
      : [];
    const stopsByRoute = stops.reduce<Record<string, RouteRunStop[]>>((acc, stop) => {
      acc[stop.routeId] = [...(acc[stop.routeId] || []), stop];
      return acc;
    }, {});
    const exceptionsByRoute = exceptions.reduce<Record<string, DispatchException[]>>(
      (acc, exception) => {
        if (!exception.routeId) return acc;
        acc[exception.routeId] = [...(acc[exception.routeId] || []), exception];
        return acc;
      },
      {},
    );
    const cargoJobs = await this.loadCargoJobs(routes, stopsByRoute);
    const dispatchReadiness = Object.fromEntries(
      routes.map((route) => [
        route.id,
        this.buildDispatchReadiness(
          route,
          stopsByRoute[route.id] || [],
          exceptionsByRoute[route.id] || [],
          cargoJobs,
        ),
      ]),
    );
    return {
      ok: true,
      routes,
      routeRunStops: includeProofStatus && organizationId
        ? await this.withBoardProofStatus(stops, organizationId)
        : stops,
      exceptions,
      dispatchReadiness,
    };
  }

  async list(actor?: Actor): Promise<RouteRunsListResponse> {
    const driver = await this.resolveActorDriver(actor);
    const routes = await this.routes.find({
      where: driver
        ? { organizationId: actor?.organizationId, driverId: driver.id }
        : this.routeListWhere(actor?.organizationId),
      order: { createdAt: 'DESC' },
    });
    return { ok: true, routeRuns: routes };
  }

  async detail(
    routeId: string,
    actor?: Actor,
  ): Promise<RouteRunsDetailResponse> {
    if (this.isDriverOnlyActor(actor)) {
      return this.withActiveRouteRead(routeId, actor, (route, manager) =>
        this.detailForRoute(route, actor, manager));
    }
    return this.detailForRoute(await this.getAccessibleRoute(routeId, actor), actor);
  }

  private async detailForRoute(
    route: Route,
    actor?: Actor,
    manager?: EntityManager,
  ): Promise<RouteRunsDetailResponse> {
    const stops = await (manager?.getRepository(RouteRunStop) || this.routeRunStops).find({
      where: this.stopListWhere(route.id, actor?.organizationId),
      order: { stopSequence: 'ASC' },
    });
    const stopIds = stops.map((stop) => stop.id);
    const evidenceOrganizationId = route.organizationId || actor?.organizationId;
    const exceptions = await (manager?.getRepository(DispatchException) || this.exceptions).find({
      where: this.exceptionRouteWhere(route.id, actor?.organizationId),
      order: { createdAt: 'DESC' },
    });
    const stopEvents = stopIds.length
      ? await (manager?.getRepository(StopEvent) || this.stopEvents).find({
          where: {
            routeRunStopId: In(stopIds),
            ...(evidenceOrganizationId ? { organizationId: evidenceOrganizationId } : {}),
          },
          order: { happenedAt: 'ASC' },
        })
      : [];
    const proofArtifacts = stopIds.length
      ? await (manager?.getRepository(ProofArtifact) || this.proofs).find({
          where: {
            routeRunStopId: In(stopIds),
            ...(evidenceOrganizationId ? { organizationId: evidenceOrganizationId } : {}),
          },
          order: { createdAt: 'ASC' },
        })
      : [];
    const notificationDeliveries: NotificationDelivery[] =
      this.notificationsService
        ? await this.notificationsService.list(route.organizationId || actor?.organizationId, route.id, manager)
        : [];
    const messages = this.routeRunMessages
      ? await (manager?.getRepository(RouteRunMessage) || this.routeRunMessages).find({
          where: route.organizationId || actor?.organizationId
            ? {
                routeId: route.id,
                organizationId: route.organizationId || actor?.organizationId,
              }
            : { routeId: route.id },
          order: { createdAt: 'ASC' },
        })
      : [];
    const vehicle = this.vehicles && route.vehicleId
      ? await (manager?.getRepository(Vehicle) || this.vehicles).findOne({
          where: route.organizationId || actor?.organizationId
            ? {
                id: route.vehicleId,
                organizationId: route.organizationId || actor?.organizationId,
              }
            : { id: route.vehicleId },
        })
      : null;
    return {
      ok: true,
      routeRun: route,
      vehicleOperatingRules: (vehicle?.routingProfile?.operatingRules || [])
        .filter((rule) => rule.active !== false),
      stops: await this.enrichStops(stops, route.organizationId || actor?.organizationId || null, actor, manager),
      exceptions,
      stopEvents,
      proofArtifacts,
      notificationDeliveries,
      messages,
      dispatchReadiness: this.buildDispatchReadiness(route, stops, exceptions,
        await this.loadCargoJobs([route], { [route.id]: stops }, manager)),
    };
  }

  async dispatchRoute(routeId: string, payload: DispatchRoutePayload = {}, actor?: Actor) {
    const note = String(payload.note || '').trim();
    const dispatchedAt = routeEventTime();
    const { route, serviceAccessVersion } = await this.transitionActiveRoute(routeId, actor, async (current, manager) => {
      const readiness = await this.getDispatchReadiness(current, actor, manager);
      if (!readiness.ready) {
        throw new BadRequestException({
          message: 'Route is not ready to dispatch',
          blockers: readiness.blockers,
        });
      }
      await assertRouteResourcesAvailable(manager, current);
      current.status = RouteStatus.ASSIGNED;
      current.workflowStatus = RouteWorkflowStatus.READY_FOR_DISPATCH;
      current.dispatchedAt = dispatchedAt;
      current.dispatchedByUserId = actor?.userId || null;
      current.dispatchNote = note || null;
    }, (saved) => ({ eventType: 'route.published', payload: { routeRun: saved } }));
    if (note) {
      await this.createRouteMessage(route.id, { body: note }, actor);
    }
    this.audit.record({ actorId: actor?.userId || 'system', actorType: 'user', entityType: 'route_run', entityId: routeId, action: 'route-run.dispatched', source: 'user', newValue: { status: route.status, workflowStatus: route.workflowStatus, dispatchedAt, dispatchedByUserId: route.dispatchedByUserId, dispatchNote: route.dispatchNote }, metadata: { organizationId: actor?.organizationId } });
    await this.notifyRouteJobs(route, 'assignment', { expectedServiceAccessVersion: serviceAccessVersion }, actor);
    return { ok: true, routeRun: route };
  }

  async startRoute(routeId: string, actor?: Actor) {
    const { route } = await this.transitionActiveRoute(routeId, actor, async (current, manager) => {
      if (![RouteStatus.PLANNED, RouteStatus.ASSIGNED].includes(current.status)) {
        throw new BadRequestException(`Route is no longer active for start: ${current.status}`);
      }
      assertRouteOperationallyVerified(current.routeData);
      const readiness = await this.getDispatchReadiness(current, actor, manager);
      if (!readiness.ready) {
        throw new BadRequestException({
          message: 'Route is not ready to start',
          blockers: readiness.blockers,
        });
      }
      const actualStart = routeEventTime();
      await assertRouteResourcesAvailable(manager, { ...current, status: RouteStatus.IN_PROGRESS, actualStart }, 'start');
      current.status = RouteStatus.IN_PROGRESS;
      current.workflowStatus = RouteWorkflowStatus.IN_PROGRESS;
      current.actualStart = actualStart;
    }, (saved) => ({ eventType: 'route-run.started', payload: { routeRun: saved } }));
    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run',
      entityId: routeId,
      action: 'route-run.started',
      source: 'user',
      newValue: { status: route.status, workflowStatus: route.workflowStatus, actualStart: route.actualStart },
      metadata: { organizationId: route.organizationId || actor?.organizationId },
    });
    await this.processRouteTimedNotifications(route);
    return { ok: true, routeRun: route };
  }

  async completeRoute(routeId: string, actor?: Actor) {
    const { route } = await this.transitionActiveRoute(routeId, actor, async (current, manager) => {
      if (current.status !== RouteStatus.IN_PROGRESS) {
        throw new BadRequestException(`Route must be 'in_progress' to complete. Current: ${current.status}`);
      }
      await reconcileRouteCompletion(manager, current);
    }, (saved) => ({ eventType: 'route-run.completed', payload: { routeRun: saved } }));
    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run',
      entityId: routeId,
      action: 'route-run.completed',
      source: 'user',
      newValue: { status: route.status, workflowStatus: route.workflowStatus, completedAt: route.completedAt },
      metadata: { organizationId: route.organizationId || actor?.organizationId },
    });
    return { ok: true, routeRun: route };
  }

  async reassign(routeId: string, payload: { driverId?: string; vehicleId?: string; reason?: string }, actor?: Actor) {
    const { route } = await this.transitionActiveRoute(routeId, actor, async (current, manager) => {
      if (current.status === RouteStatus.COMPLETED || current.status === RouteStatus.CANCELLED) {
        throw new BadRequestException(`Route is no longer active: ${current.status}`);
      }
      const organizationId = actor?.organizationId;
      if (!organizationId || current.organizationId !== organizationId) {
        throw new BadRequestException('Organization scope required for reassignment');
      }
      assertRouteOperationallyVerified(current.routeData);
      let nextVehicleId = payload.vehicleId || current.vehicleId;
      const nextDriverId = payload.driverId !== undefined ? payload.driverId || null : current.driverId;
      if (nextDriverId) {
        const driver = await manager.getRepository(Driver).findOne({
          where: { id: nextDriverId, organizationId },
        });
        if (!driver) throw new NotFoundException('Driver is unavailable to this organization');
        if (payload.driverId !== undefined && !payload.vehicleId && driver.currentVehicleId) {
          nextVehicleId = driver.currentVehicleId;
        }
      }
      const vehicle = nextVehicleId && await manager.getRepository(Vehicle).findOne({
        where: { id: nextVehicleId, organizationId },
      });
      if (!vehicle) throw new NotFoundException('Vehicle is unavailable to this organization');
      // Cargo fingerprints represent jobs, not the truck's load limits. Neither a
      // direct selection nor a driver's default truck can transfer this solve.
      if (nextVehicleId !== current.vehicleId) {
        throw new BadRequestException({
          code: 'ROUTE_VEHICLE_REQUIRES_REOPTIMIZATION',
          message: 'Keep the planned vehicle or reoptimize in Routing before changing vehicles.',
        });
      }
      await assertRouteResourcesAvailable(manager, { ...current, driverId: nextDriverId });
      current.driverId = nextDriverId;
      await manager.getRepository(RouteAssignment).save(this.routeAssignments.create({
        organizationId: current.organizationId,
        routeId,
        driverId: current.driverId || null,
        vehicleId: current.vehicleId || null,
        assignedByUserId: actor?.userId || null,
        reason: payload.reason || 'manual reassignment',
      }));
    });
    return { ok: true, routeRun: route };
  }

  private async transitionStop(
    stopId: string,
    nextStatus: RouteRunStop['status'],
    actor: Actor | undefined,
    payload: Record<string, unknown> = {},
    relatedWrite?: (stop: RouteRunStop, manager: EntityManager) => Promise<void>,
    webhook?: (stop: RouteRunStop) => RouteWebhookEvent,
  ) {
    const { stop, serviceAccessVersion, isPickup } = await this.withActiveStopMutation(stopId, actor,
      async (current, manager, route, serviceAccessVersion) => {
      if (route.status !== RouteStatus.IN_PROGRESS) {
        throw new BadRequestException(`Route has not started: ${route.status}`);
      }
      if (TERMINAL_STOP_STATUSES.has(current.status)) {
        throw new BadRequestException(`Stop already has a terminal outcome: ${current.status}`);
      }
      if (nextStatus === 'ARRIVED' && current.status === 'ARRIVED') {
        throw new BadRequestException('Stop is already arrived');
      }
      const pair = pairedStops(route, current.jobId);
      const isPickup = !!pair && current.jobStopId === pair.pickup;
      if (pair && !isPickup && (nextStatus === 'ARRIVED' || nextStatus === 'SERVICED')) {
        const pickup = await manager.getRepository(RouteRunStop).findOne({
          where: { organizationId: route.organizationId, routeId: route.id, jobId: current.jobId, jobStopId: pair.pickup },
          lock: { mode: 'pessimistic_read' },
        });
        if (current.jobStopId !== pair.delivery || pickup?.status !== 'SERVICED' || pickup.stopSequence >= current.stopSequence) {
          throw new BadRequestException('Complete the pickup before arriving at or servicing the delivery.');
        }
      }
      current.status = nextStatus;
      if (nextStatus === 'ARRIVED') current.actualArrival = routeEventTime();
      if (['SERVICED', 'FAILED', 'RESCHEDULED', 'SKIPPED'].includes(nextStatus)) current.actualDeparture = routeEventTime();
      if (payload.note) current.notes = String(payload.note);
      await manager.getRepository(RouteRunStop).save(current);
      await manager.getRepository(StopEvent).save(this.stopEvents.create({
        organizationId: current.organizationId || actor?.organizationId || null,
        routeRunStopId: current.id,
        eventType: nextStatus,
        actorUserId: actor?.userId || null,
        payload,
      }));
      await relatedWrite?.(current, manager);
      if (webhook) {
        const event = webhook(current);
        await this.stageWebhookEvent(manager, route.organizationId, event.eventType, event.payload);
      }
      return { stop: current, serviceAccessVersion, isPickup };
    });
    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run_stop',
      entityId: stop.id,
      action: `route-run-stop.${String(nextStatus).toLowerCase()}`,
      source: 'user',
      newValue: {
        status: stop.status,
        routeId: stop.routeId,
        actualArrival: stop.actualArrival,
        actualDeparture: stop.actualDeparture,
        ...payload,
      },
      metadata: { organizationId: stop.organizationId || actor?.organizationId },
    });
    return { stop, serviceAccessVersion, isPickup };
  }

  async markArrived(stopId: string, actor?: Actor) {
    const { stop, serviceAccessVersion, isPickup } = await this.transitionStop(stopId, 'ARRIVED', actor, {}, undefined,
      (saved) => ({ eventType: 'stop.arrived', payload: { stop: saved } }));
    if (isPickup) return { ok: true, stop };
    const route = await this.getRoute(
      stop.routeId,
      stop.organizationId || actor?.organizationId || undefined,
    );
    await this.notifyRouteJobs(
      route,
      'arriving_soon',
      { routeRunStopId: stop.id, jobId: stop.jobId, expectedServiceAccessVersion: serviceAccessVersion },
      actor,
    );
    return { ok: true, stop };
  }

  async markServiced(stopId: string, actor?: Actor) {
    const currentStop = await this.getStop(stopId, actor);
    await this.assertRequiredProof(currentStop);
    const route = await this.getRoute(
      currentStop.routeId,
      currentStop.organizationId || actor?.organizationId || undefined,
    );
    const completedAt = new Date();
    const completionLocationEvidence = await this.getCompletionLocationEvidence(
      currentStop,
      route,
      completedAt,
    );
    const { stop, serviceAccessVersion, isPickup } = await this.transitionStop(stopId, 'SERVICED', actor, {
      completionLocationEvidence,
    }, async (current, manager) => {
      if (completionLocationEvidence.status === 'attention') {
        await manager.getRepository(DispatchException).save(this.exceptions.create({
          organizationId: current.organizationId || actor?.organizationId || null,
          routeId: current.routeId,
          routeRunStopId: current.id,
          code: 'COMPLETION_LOCATION_VARIANCE',
          message: `Completion was recorded ${completionLocationEvidence.varianceMeters} m from the planned stop.`,
          status: 'OPEN',
          details: completionLocationEvidence,
        }));
      }
    }, (saved) => ({ eventType: 'stop.serviced', payload: { stop: saved } }));
    if (!isPickup) await this.notifyRouteJobs(
      route,
      'delivered',
      { routeRunStopId: stop.id, jobId: stop.jobId, expectedServiceAccessVersion: serviceAccessVersion },
      actor,
    );
    await this.processRouteTimedNotifications(route);
    return { ok: true, stop };
  }
  async addNote(stopId: string, note: string, actor?: Actor) {
    const stop = await this.withActiveStopMutation(stopId, actor, async (current, manager) => {
      current.notes = note;
      await manager.getRepository(RouteRunStop).save(current);
      await manager.getRepository(StopEvent).save(this.stopEvents.create({
        organizationId: current.organizationId || actor?.organizationId || null,
        routeRunStopId: current.id,
        eventType: 'NOTE_ADDED',
        actorUserId: actor?.userId || null,
        payload: { note },
      }));
      return current;
    });
    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run_stop',
      entityId: stop.id,
      action: 'route-run-stop.note-added',
      source: 'user',
      newValue: { routeId: stop.routeId, note },
      metadata: { organizationId: stop.organizationId || actor?.organizationId },
    });
    return { ok: true, stop };
  }

  async failStop(stopId: string, reason: string, actor?: Actor) {
    let exception!: DispatchException;
    const { stop, serviceAccessVersion } = await this.transitionStop(stopId, 'FAILED', actor, { reason }, async (current, manager) => {
      exception = await manager.getRepository(DispatchException).save(this.exceptions.create({
        organizationId: current.organizationId || actor?.organizationId || null,
        routeId: current.routeId,
        routeRunStopId: current.id,
        code: 'STOP_FAILED',
        message: reason,
        status: 'OPEN',
        details: { reason },
      }));
    }, (saved) => ({ eventType: 'stop.failed', payload: { stop: saved, exception } }));
    const route = await this.getRoute(stop.routeId, stop.organizationId || actor?.organizationId || undefined);
    await this.notifyRouteJobs(
      route,
      'failed_delivery',
      { routeRunStopId: stop.id, jobId: stop.jobId, reason, expectedServiceAccessVersion: serviceAccessVersion },
      actor,
    );
    return { ok: true, stop, exception };
  }

  async rescheduleStop(stopId: string, reason: string, actor?: Actor) {
    let exception!: DispatchException;
    const { stop, serviceAccessVersion } = await this.transitionStop(stopId, 'RESCHEDULED', actor, { reason }, async (current, manager) => {
      exception = await manager.getRepository(DispatchException).save(this.exceptions.create({
        organizationId: current.organizationId || actor?.organizationId || null,
        routeId: current.routeId,
        routeRunStopId: current.id,
        code: 'STOP_RESCHEDULED',
        message: reason,
        status: 'OPEN',
        details: { reason },
      }));
    }, (saved) => ({ eventType: 'exception.opened', payload: { stop: saved, exception } }));
    const route = await this.getRoute(stop.routeId, stop.organizationId || actor?.organizationId || undefined);
    await this.notifyRouteJobs(
      route,
      'eta_updated',
      { routeRunStopId: stop.id, jobId: stop.jobId, reason, expectedServiceAccessVersion: serviceAccessVersion },
      actor,
    );
    return { ok: true, stop, exception };
  }

  async proofReceipt(stopId: string, actionId: string, actor?: Actor) {
    return this.withActiveStopRead(stopId, actor, async (current, manager) => {
      const result = await readCapture(manager, proofScope(current, actor?.userId, actionId));
      return { status: result?.status ?? 'missing', proofId: result?.proof?.id ?? null };
    });
  }

  async addProof(stopId: string, payload: { actionId?: string; type: string; uri: string; metadata?: Record<string, unknown> }, actor?: Actor) {
    const stop = await this.getStop(stopId, actor);
    const proofType = String(payload.type || '').trim().toUpperCase();
    const metadata = payload.metadata || {};
    if (proofType !== 'SIGNATURE') {
      throw new BadRequestException('File proof must be submitted through the proof upload endpoint');
    }
    if (proofType === 'SIGNATURE') {
      const signerName = typeof metadata.signerName === 'string' ? metadata.signerName.trim() : '';
      if (!signerName) {
        throw new BadRequestException('Signature proof requires signerName metadata');
      }
      if (!hasDrawableSignature(metadata)) {
        throw new BadRequestException('Signature proof requires a valid drawn trace');
      }
    }
    const digest = payload.actionId ? proofDigest([proofType, payload.uri, metadata]) : '';
    const { proof, replayed } = await this.withActiveStopMutation(stopId, actor, async (current, manager, route) => {
      const scope = payload.actionId && proofScope(current, actor?.userId, payload.actionId);
      if (scope) {
        const prior = await replayCapture(manager, scope, proofType, digest);
        if (prior) return { proof: prior, replayed: true };
      }
      if (!this.isOutstandingStop(current)) throw new BadRequestException('Stop is no longer active');
      const saved = await manager.getRepository(ProofArtifact).save(this.proofs.create({
        organizationId: current.organizationId,
        routeRunStopId: current.id,
        type: proofType,
        uri: 'inline-signature',
        createdByUserId: actor?.userId || null,
        metadata,
      }));
      if (scope) await reserveCapture(manager, scope, proofType, digest, null, saved.id);
      await manager.getRepository(StopEvent).save(this.stopEvents.create({
        organizationId: current.organizationId,
        routeRunStopId: current.id,
        eventType: 'PROOF_CAPTURED',
        actorUserId: actor?.userId || null,
        payload: { proofId: saved.id, type: saved.type },
      }));
      await this.stageWebhookEvent(manager, route.organizationId, 'proof.captured', {
        stop: current, proof: saved,
      });
      return { proof: saved, replayed: false };
    });
    if (replayed) return { ok: true, proof };
    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run_stop',
      entityId: stop.id,
      action: 'route-run-stop.proof-captured',
      source: 'user',
      newValue: { routeId: stop.routeId, proofId: proof.id, type: proof.type, uri: proof.uri },
      metadata: { organizationId: stop.organizationId || actor?.organizationId },
    });
    return { ok: true, proof };
  }

  async addProofFile(
    stopId: string,
    payload: { actionId?: string; type: 'BOL' | 'DOCUMENT'; metadata?: string },
    file: UploadedProofFile | undefined,
    actor?: Actor,
  ) {
    const stop = await this.getStop(stopId, actor);
    const proofType = String(payload.type || '').trim().toUpperCase();
    if (!['BOL', 'DOCUMENT'].includes(proofType)) {
      throw new BadRequestException('Proof file type must be BOL or DOCUMENT');
    }
    if (!file?.buffer?.length) {
      throw new BadRequestException('Proof file is required');
    }
    const resolvedMimeType = resolveProofUploadMimeType(
      file.mimetype,
      file.buffer,
    );
    if (!resolvedMimeType) {
      throw new BadRequestException(
        'Unsupported proof file type. Allowed: JPG, PNG, WEBP, PDF.',
      );
    }
    const userMetadata = this.parseProofMetadata(payload.metadata);
    const capturedAt = new Date().toISOString();
    const fileInput = {
      organizationId: stop.organizationId,
      routeRunStopId: stop.id,
      type: proofType as 'BOL' | 'DOCUMENT',
      originalName: file.originalname || 'proof-file',
      mimeType: resolvedMimeType,
      buffer: file.buffer,
    };
    const planned = this.getProofStorage().planProofFile(fileInput);
    const digest = payload.actionId ? proofDigest([
      proofType, fileInput.originalName, resolvedMimeType, file.buffer.length, planned.metadata.checksumSha256, userMetadata,
    ]) : '';
    // The reservation commits before storage. If the process dies or PUT times out,
    // an operator can locate the exact possible object without exposing it as proof.
    const reservation = await this.withActiveStopMutation(stopId, actor, async (current, manager) => {
      if (current.organizationId !== fileInput.organizationId || current.id !== fileInput.routeRunStopId) {
        throw new ServiceUnavailableException('Proof ownership changed before upload');
      }
      const scope = payload.actionId && proofScope(current, actor?.userId, payload.actionId);
      if (scope) {
        const prior = await replayCapture(manager, scope, proofType, digest);
        if (prior) return { replay: prior };
      }
      if (!this.isOutstandingStop(current)) throw new BadRequestException('Stop is no longer active');
      const repository = manager.getRepository(ProofUploadIntent);
      const intent = await repository.save(repository.create({
        organizationId: current.organizationId,
        routeRunStopId: current.id,
        storageUri: planned.uri,
        storageKey: planned.metadata.storageKey,
        storageProvider: planned.metadata.storageProvider,
        storageBucket: planned.metadata.storageBucket || null,
        status: 'pending',
        proofId: null,
        settledAt: null,
      }));
      if (scope) await reserveCapture(manager, scope, proofType, digest, intent.id, null);
      return { intent };
    });
    if (reservation.replay) return { ok: true, proof: reservation.replay };
    const { intent } = reservation;
    let storedForCleanup: StoredProofFile | undefined;
    let savedProof!: { proof: ProofArtifact; stored: StoredProofFile };
    try {
      savedProof = await this.withActiveStopMutation(stopId, actor, async (current, manager, route) => {
        if (!this.isOutstandingStop(current) || current.routeId !== stop.routeId) {
          throw new BadRequestException('Stop is no longer active');
        }
        const intentRepository = manager.getRepository(ProofUploadIntent);
        const currentIntent = await intentRepository.findOne({
          where: { id: intent.id, organizationId: current.organizationId, routeRunStopId: current.id, status: 'pending' },
          lock: { mode: 'pessimistic_write' },
        });
        if (!currentIntent || currentIntent.storageUri !== planned.uri ||
          currentIntent.storageKey !== planned.metadata.storageKey) {
          throw new ServiceUnavailableException('Proof upload reservation is unavailable');
        }
        // Storage starts only while this transaction holds the organization lock.
        // Suspension cannot commit until this in-flight upload finishes.
        const stored = await this.getProofStorage().saveProofFile(fileInput, planned);
        if (stored.uri !== planned.uri) {
          throw new ServiceUnavailableException('Proof upload returned a different object');
        }
        storedForCleanup = stored;
        const proof = await manager.getRepository(ProofArtifact).save(this.proofs.create({
          organizationId: current.organizationId,
          routeRunStopId: current.id,
          type: proofType,
          uri: stored.uri,
          createdByUserId: actor?.userId || null,
          metadata: {
            ...userMetadata,
            ...stored.metadata,
            capturedAt,
            source:
              typeof userMetadata.source === 'string'
                ? userMetadata.source
                : 'driver-pwa',
          },
        }));
        await manager.getRepository(StopEvent).save(this.stopEvents.create({
          organizationId: current.organizationId,
          routeRunStopId: current.id,
          eventType: 'PROOF_CAPTURED',
          actorUserId: actor?.userId || null,
          payload: {
            proofId: proof.id,
            type: proof.type,
            originalName: stored.metadata.originalName,
            mimeType: stored.metadata.mimeType,
            size: stored.metadata.size,
          },
        }));
        currentIntent.status = 'completed';
        currentIntent.proofId = proof.id;
        currentIntent.settledAt = new Date();
        await intentRepository.save(currentIntent);
        if (payload.actionId) {
          await settleCapture(manager, proofScope(current, actor?.userId, payload.actionId), intent.id, proof.id);
        }
        await this.stageWebhookEvent(manager, route.organizationId, 'proof.captured', {
          stop: current, proof,
        });
        return { proof, stored };
      });
    } catch (error) {
      if (storedForCleanup) {
        await this.cleanupFailedStoredProof(storedForCleanup, {
          organizationId: stop.organizationId,
          routeRunStopId: stop.id,
        }, intent.id);
      }
      throw error;
    }
    const { proof, stored } = savedProof;
    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run_stop',
      entityId: stop.id,
      action: 'route-run-stop.proof-file-captured',
      source: 'user',
      newValue: {
        routeId: stop.routeId,
        proofId: proof.id,
        type: proof.type,
        uri: proof.uri,
        originalName: stored.metadata.originalName,
      },
      metadata: { organizationId: stop.organizationId || actor?.organizationId },
    });
    return { ok: true, proof };
  }

  async recordProofDecision(
    stopId: string,
    payload: { type: 'BOL' | 'DOCUMENTS'; required: boolean; reason?: string },
    actor?: Actor,
  ) {
    const stop = await this.getStop(stopId, actor);
    const decisionType = String(payload.type || '').trim().toUpperCase();
    if (!['BOL', 'DOCUMENTS'].includes(decisionType)) {
      throw new BadRequestException('Proof decision type must be BOL or DOCUMENTS');
    }
    if (payload.required !== false) {
      throw new BadRequestException('Only no-proof-needed decisions are supported');
    }

    const proofType = decisionType === 'BOL' ? 'BOL_DECISION' : 'DOCUMENTS_DECISION';
    const metadata = {
      required: false,
      reason: payload.reason || null,
      capturedAt: new Date().toISOString(),
      source: 'driver-pwa',
    };
    const proof = await this.withActiveStopMutation(stopId, actor, async (current, manager) => {
      if (!this.isOutstandingStop(current)) throw new BadRequestException('Stop is no longer active');
      const proofRepository = manager.getRepository(ProofArtifact);
      const existing = await proofRepository.findOne({
        where: {
          routeRunStopId: current.id,
          type: proofType,
          organizationId: current.organizationId,
        },
        lock: { mode: 'pessimistic_write' },
      });
      const saved = await proofRepository.save(this.proofs.create({
        ...(existing || {}),
        organizationId: current.organizationId,
        routeRunStopId: current.id,
        type: proofType,
        uri: 'proof-decision',
        createdByUserId: actor?.userId || existing?.createdByUserId || null,
        metadata,
      }));
      await manager.getRepository(StopEvent).save(this.stopEvents.create({
        organizationId: current.organizationId,
        routeRunStopId: current.id,
        eventType: 'PROOF_DECISION',
        actorUserId: actor?.userId || null,
        payload: { proofId: saved.id, type: decisionType, required: false },
      }));
      return saved;
    });
    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run_stop',
      entityId: stop.id,
      action: 'route-run-stop.proof-decision',
      source: 'user',
      newValue: { routeId: stop.routeId, proofId: proof.id, type: decisionType, required: false },
      metadata: { organizationId: stop.organizationId || actor?.organizationId },
    });
    return { ok: true, proof };
  }

  async getProofArtifactDownload(proofId: string, actor?: Actor) {
    return this.withActiveCustomerRead(actor, async (manager) => {
      const proof = await manager.getRepository(ProofArtifact).findOne({
        where: { id: proofId, organizationId: actor!.organizationId },
      });
      if (!proof) {
        throw new NotFoundException(`Proof artifact not found: ${proofId}`);
      }
      const stop = await this.getStop(proof.routeRunStopId, actor, manager);
      if (proof.uri === 'inline-signature' || proof.uri === 'proof-decision') {
        throw new BadRequestException('This proof artifact does not have a downloadable file');
      }
      const file = await this.getProofStorage().readProofFile(proof.uri, proof.metadata || {}, {
        organizationId: stop.organizationId,
        routeRunStopId: stop.id,
      });
      if (Buffer.isBuffer(file.body)) return file;

      // Local storage returns a lazy stream. Consume it while service access is
      // locked so suspension cannot commit before the file read completes.
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of file.body) {
        const part = Buffer.from(chunk);
        size += part.length;
        if (size > PROOF_UPLOAD_OPTIONS.limits.fileSize) {
          file.body.destroy();
          throw new BadRequestException('Proof file exceeds the download limit');
        }
        chunks.push(part);
      }
      return { ...file, body: Buffer.concat(chunks, size), size };
    });
  }

  async getStopTimeline(
    stopId: string,
    actor?: Actor,
  ): Promise<RouteRunStopTimelineResponse> {
    const read = async (stop: RouteRunStop, manager?: EntityManager): Promise<RouteRunStopTimelineResponse> => {
      const organizationId = stop.organizationId || actor?.organizationId;
      const events = await (manager?.getRepository(StopEvent) || this.stopEvents).find({
        where: { routeRunStopId: stop.id, ...(organizationId ? { organizationId } : {}) },
        order: { happenedAt: 'ASC' },
      });
      return { ok: true, stop, events };
    };
    return this.isDriverOnlyActor(actor)
      ? this.withActiveStopRead(stopId, actor, read)
      : read(await this.getStop(stopId, actor));
  }

  async getStopProofs(
    stopId: string,
    actor?: Actor,
  ): Promise<RouteRunStopProofsResponse> {
    const read = async (stop: RouteRunStop, manager?: EntityManager): Promise<RouteRunStopProofsResponse> => {
      const organizationId = stop.organizationId || actor?.organizationId;
      const proofs = await (manager?.getRepository(ProofArtifact) || this.proofs).find({
        where: { routeRunStopId: stop.id, ...(organizationId ? { organizationId } : {}) },
        order: { createdAt: 'ASC' },
      });
      return { ok: true, stop, proofs };
    };
    return this.isDriverOnlyActor(actor)
      ? this.withActiveStopRead(stopId, actor, read)
      : read(await this.getStop(stopId, actor));
  }

  async listRouteMessages(
    routeId: string,
    actor?: Actor,
  ): Promise<RouteRunMessagesResponse> {
    const repository = this.getMessagesRepository();
    const read = async (route: Route, manager?: EntityManager): Promise<RouteRunMessagesResponse> => {
      const messages = await (manager?.getRepository(RouteRunMessage) || repository).find({
        where: route.organizationId || actor?.organizationId
          ? {
              routeId: route.id,
              organizationId: route.organizationId || actor?.organizationId,
            }
          : { routeId: route.id },
        order: { createdAt: 'ASC' },
      });
      return {
        ok: true,
        messages,
        unreadCount: this.getUnreadMessages(messages, actor).length,
      };
    };
    return this.isDriverOnlyActor(actor)
      ? this.withActiveRouteRead(routeId, actor, read)
      : read(await this.getAccessibleRoute(routeId, actor));
  }

  async createRouteMessage(
    routeId: string,
    payload: { body: string; routeRunStopId?: string },
    actor?: Actor,
  ) {
    const body = String(payload.body || '').trim();
    if (!body) {
      throw new BadRequestException('Message body is required');
    }
    this.getMessagesRepository();
    const senderRole = this.getMessageSenderRole(actor);
    const { route, message } = await this.withActiveRouteMutation(routeId, actor, async (route, manager) => {
      if (payload.routeRunStopId) {
        const stop = await manager.getRepository(RouteRunStop).findOne({
          where: { id: payload.routeRunStopId, organizationId: route.organizationId },
          lock: { mode: 'pessimistic_read' },
        });
        if (!stop) throw new NotFoundException(`Route run stop not found: ${payload.routeRunStopId}`);
        if (stop.routeId !== route.id) {
          throw new BadRequestException('Message stop does not belong to this route run');
        }
      }
      const repository = manager.getRepository(RouteRunMessage);
      const now = new Date();
      const message = await repository.save(repository.create({
        organizationId: route.organizationId,
        routeId: route.id,
        routeRunStopId: payload.routeRunStopId || null,
        senderUserId: actor?.userId || null,
        senderRole,
        body,
        readByDriverAt: senderRole === 'DRIVER' ? now : null,
        readByDispatchAt: senderRole === 'DISPATCH' ? now : null,
      }));
      return { route, message };
    });

    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'route_run',
      entityId: route.id,
      action: 'route-run-message.created',
      source: 'user',
      newValue: {
        messageId: message.id,
        routeRunStopId: message.routeRunStopId,
        senderRole: message.senderRole,
      },
      metadata: { organizationId: route.organizationId || actor?.organizationId },
    });

    return {
      ok: true,
      message,
    };
  }

  async markRouteMessagesRead(
    routeId: string,
    messageIds: string[],
    actor?: Actor,
  ): Promise<RouteRunMessagesResponse> {
    if (!Array.isArray(messageIds) || !messageIds.length || messageIds.length > 100) {
      throw new BadRequestException('Provide between one and 100 observed message IDs');
    }
    const observed = new Set(messageIds);
    this.getMessagesRepository();
    return this.withActiveRouteMutation(routeId, actor, async (route, manager) => {
      const repository = manager.getRepository(RouteRunMessage);
      const messages = await repository.find({
        where: { routeId: route.id, organizationId: route.organizationId },
        order: { createdAt: 'ASC' },
      });
      const now = new Date();
      const senderRole = this.getMessageSenderRole(actor);
      const changed = messages.filter((message) => {
        if (!observed.has(message.id)) return false;
        if (senderRole === 'DRIVER') {
          if (message.senderRole === 'DRIVER' || message.readByDriverAt) return false;
          message.readByDriverAt = now;
          return true;
        }
        if (message.senderRole !== 'DRIVER' || message.readByDispatchAt) return false;
        message.readByDispatchAt = now;
        return true;
      });
      if (changed.length) await repository.save(changed);
      return {
        ok: true,
        messages,
        unreadCount: this.getUnreadMessages(messages, actor).length,
      };
    });
  }

  async createException(
    payload: {
      routeId?: string;
      routeRunStopId?: string;
      code: string;
      message: string;
      details?: Record<string, unknown>;
    },
    actor?: Actor,
  ) {
    if (!payload.routeId && !payload.routeRunStopId) {
      throw new BadRequestException('routeId or routeRunStopId is required');
    }
    if (!payload.code || !payload.message) {
      throw new BadRequestException('code and message are required');
    }

    const stop = payload.routeRunStopId
      ? await this.getStop(payload.routeRunStopId, actor)
      : null;
    const routeId = payload.routeId || stop?.routeId;
    if (!routeId) {
      throw new BadRequestException('Unable to resolve route for exception');
    }

    const { route, exception, jobId, serviceAccessVersion } = await this.withActiveRouteMutation(routeId, actor,
      async (route, manager, serviceAccessVersion) => {
      const currentStop = payload.routeRunStopId
        ? await manager.getRepository(RouteRunStop).findOne({
            where: { id: payload.routeRunStopId, organizationId: route.organizationId },
            lock: { mode: 'pessimistic_read' },
          })
        : null;
      if (payload.routeRunStopId && !currentStop) {
        throw new NotFoundException(`Route run stop not found: ${payload.routeRunStopId}`);
      }
      if (currentStop && currentStop.routeId !== route.id) {
        throw new BadRequestException('Exception stop does not belong to this route run');
      }
      const repository = manager.getRepository(DispatchException);
      const exception = await repository.save(repository.create({
        organizationId: route.organizationId,
        routeId: route.id,
        routeRunStopId: currentStop?.id || null,
        code: payload.code,
        message: payload.message,
        status: 'OPEN',
        details: payload.details || {},
      }));
      await this.stageWebhookEvent(manager, route.organizationId, 'exception.opened', { exception });
      return { route, exception, jobId: currentStop?.jobId || null, serviceAccessVersion };
    });

    this.audit.record({
      actorId: actor?.userId || 'system',
      actorType: 'user',
      entityType: 'exception',
      entityId: exception.id,
      action: 'exception.created',
      source: 'user',
      newValue: {
        routeId: route.id,
        routeRunStopId: exception.routeRunStopId,
        code: exception.code,
        message: exception.message,
      },
      metadata: { organizationId: route.organizationId || actor?.organizationId },
    });

    await this.notifyRouteJobs(
      route,
      'exception',
      {
        routeRunStopId: exception.routeRunStopId || null,
        jobId,
        reason: payload.message,
        expectedServiceAccessVersion: serviceAccessVersion,
      },
      actor,
    );
    return { ok: true, exception };
  }

  async listExceptions(
    organizationId?: string,
  ): Promise<RouteRunsExceptionsResponse> {
    return {
      ok: true,
      exceptions: await this.exceptions.find({
        where: this.exceptionListWhere(organizationId),
        order: { createdAt: 'DESC' },
      }),
    };
  }

  async resolveException(exceptionId: string, actor?: Actor, status: 'ACKNOWLEDGED' | 'RESOLVED' = 'RESOLVED') {
    const visible = await this.exceptions.findOne({
      where: actor?.organizationId
        ? { id: exceptionId, organizationId: actor.organizationId }
        : { id: exceptionId },
    });
    if (!visible?.routeId) throw new NotFoundException(`Exception not found: ${exceptionId}`);
    const { route, exception } = await this.withActiveRouteMutation(visible.routeId, actor, async (route, manager) => {
      const saved = await transitionDispatchException(manager, { exceptionId,
        organizationId: route.organizationId, routeId: route.id,
        actorUserId: actor?.userId, status });
      await this.stageWebhookEvent(manager, route.organizationId, exceptionTransitionEventType(status), {
        exception: saved, status,
      });
      return { route, exception: saved };
    });
    return { ok: true, exception };
  }

  async createPublicTrackingLink(
    routeId: string,
    actor?: Actor,
  ): Promise<RouteRunShareLinkResponse> {
    if (!actor?.organizationId) throw new BadRequestException('Organization context is required');
    const route = await this.getAccessibleRoute(routeId, actor);
    return this.issueTrackingLink(route, actor);
  }

  async getPublicTracking(token: string): Promise<PublicTrackingResponse> {
    if (!this.jwtService) {
      throw new BadRequestException('JWT verification is unavailable');
    }

    const normalized = String(token ?? '').trim();
    if (!normalized || normalized.length > MAX_JWT_BEARER_TOKEN_LENGTH) {
      throw new BadRequestException('Invalid tracking token');
    }

    let payload: {
      kind?: string;
      routeId?: string;
      organizationId?: string | null;
      exp?: number;
      linkId?: string;
    };
    try {
      payload = await this.jwtService.verifyAsync<{
        kind?: string;
        routeId?: string;
        organizationId?: string | null;
        exp?: number;
        linkId?: string;
      }>(normalized);
    } catch {
      throw new BadRequestException('Invalid tracking token');
    }
    if (payload.kind !== 'public-tracking' || !payload.routeId) {
      throw new BadRequestException('Invalid tracking token');
    }

    if (!this.publicTrackingLifetime) throw new BadRequestException('Tracking persistence is unavailable');
    return this.publicTrackingLifetime.read(payload, (route, live) => this.presentPublicTracking(route, payload.exp || 0, live));
  }

  async revokePublicTrackingLinks(routeId: string, actor?: Actor) {
    if (!actor?.organizationId) throw new BadRequestException('Organization context is required');
    const route = await this.getAccessibleRoute(routeId, actor);
    if (!this.publicTrackingLifetime || !route.organizationId) throw new BadRequestException('Tracking persistence is unavailable');
    const result = await this.publicTrackingLifetime.revoke(route.id, route.organizationId);
    this.audit.record({
      actorId: actor.userId || 'system', actorType: 'user', entityType: 'route_run', entityId: route.id,
      action: 'route-run.tracking-location-revoked', source: 'user',
      metadata: { organizationId: route.organizationId },
    });
    return result;
  }

  private async presentPublicTracking(route: Route, exp: number, live: boolean): Promise<PublicTrackingResponse> {
    const stops = await this.routeRunStops.find({
      where: this.stopListWhere(route.id, route.organizationId),
      order: { stopSequence: 'ASC' },
    });
    const vehicle = await this.getRouteVehicle(route);
    const telemetry = live ? await this.getLatestTelemetryForVehicle(
      route.vehicleId,
      route.organizationId,
    ) : null;
    const organization =
      route.organizationId && this.organizations
        ? await this.organizations.findOne({
            where: { id: route.organizationId },
          })
        : null;
    const branding =
      organization?.settings &&
      typeof organization.settings === 'object' &&
      organization.settings !== null &&
      typeof organization.settings.branding === 'object' &&
      organization.settings.branding !== null &&
      !Array.isArray(organization.settings.branding)
        ? (organization.settings.branding as Record<string, unknown>)
        : {};

    const toIso = (value?: Date | string | null) =>
      value ? new Date(value).toISOString() : null;

    return {
      ok: true,
      organization: {
        id: organization?.id || route.organizationId || 'unknown-org',
        name: organization?.name || 'Trovan Logistics',
        slug: organization?.slug || 'trovan',
        branding: {
          brandName:
            typeof branding.brandName === 'string' ? branding.brandName : undefined,
          primaryColor:
            typeof branding.primaryColor === 'string'
              ? branding.primaryColor
              : undefined,
          accentColor:
            typeof branding.accentColor === 'string'
              ? branding.accentColor
              : undefined,
          supportEmail:
            typeof branding.supportEmail === 'string'
              ? branding.supportEmail
              : undefined,
          supportPhone:
            typeof branding.supportPhone === 'string'
              ? branding.supportPhone
              : undefined,
          trackingHeadline:
            typeof branding.trackingHeadline === 'string'
              ? branding.trackingHeadline
              : undefined,
          trackingSubtitle:
            typeof branding.trackingSubtitle === 'string'
              ? branding.trackingSubtitle
              : undefined,
        },
      },
      routeRun: {
        id: 'public-route',
        status: route.status,
        workflowStatus: route.workflowStatus || null,
        plannedStart: toIso(route.plannedStart),
        actualStart: toIso(route.actualStart),
        completedAt: toIso(route.completedAt),
        eta: toIso(route.eta),
        jobCount: typeof route.jobCount === 'number' ? route.jobCount : stops.length,
        vehicleId: vehicle ? 'public-vehicle' : null,
      },
      stops: stops.map((stop) => ({
        id: `public-stop-${stop.stopSequence}`,
        stopSequence: stop.stopSequence,
        status: stop.status,
        plannedArrival: toIso(stop.plannedArrival),
        actualArrival: toIso(stop.actualArrival),
        actualDeparture: toIso(stop.actualDeparture),
      })),
      vehicle: vehicle
        ? {
            id: 'public-vehicle',
            make: vehicle.make || 'Vehicle',
            model: vehicle.model || 'Assigned',
            licensePlate: 'Assigned vehicle',
            status: vehicle.status,
          }
        : null,
      latestTelemetry: telemetry
        ? {
            latitude: Number(telemetry.location?.lat ?? NaN),
            longitude: Number(telemetry.location?.lng ?? NaN),
            speed:
              telemetry.speed !== undefined ? Number(telemetry.speed) : null,
            heading:
              telemetry.heading !== undefined ? Number(telemetry.heading) : null,
            timestamp: telemetry.timestamp.toISOString(),
          }
        : null,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  async getDriverManifest(actor?: Actor): Promise<DriverManifestResponse> {
    return this.withActiveCustomerRead(actor, (manager) => this.getDriverManifestActive(actor, manager));
  }

  private async getDriverManifestActive(actor: Actor | undefined, manager: EntityManager): Promise<DriverManifestResponse> {
    const driver = await this.resolveActorDriver(actor, manager);
    const effectiveDriver =
      driver ||
      (actor?.organizationId && this.drivers
        ? await manager.getRepository(Driver).findOne({
            where: { organizationId: actor.organizationId },
            order: { createdAt: 'ASC' },
          })
        : null);

    if (!effectiveDriver) {
      throw new NotFoundException('Driver manifest is unavailable');
    }

    const routes = await manager.getRepository(Route).find({
      where: actor?.organizationId
        ? {
            organizationId: actor.organizationId,
            driverId: effectiveDriver.id,
          }
        : {
            driverId: effectiveDriver.id,
          },
      order: {
        plannedStart: 'ASC',
        createdAt: 'DESC',
      },
    });

    const manifestRoutes: DriverManifestResponse['routes'] = [];
    for (const selected of routes) {
      // Selection is only a hint: reassignment may commit before this route is
      // locked. Recheck the driver under a route read lock and keep it until
      // the complete manifest entry has been materialized.
      const route = await manager.getRepository(Route).findOne({
        where: { id: selected.id, organizationId: selected.organizationId, driverId: effectiveDriver.id },
        lock: { mode: 'pessimistic_read' },
      });
      if (!route) continue;
      const stops = await manager.getRepository(RouteRunStop).find({
        where: this.stopListWhere(route.id, route.organizationId),
        order: { stopSequence: 'ASC' },
      });
      const presentedStops = await this.enrichStops(
        stops,
        route.organizationId || actor?.organizationId || null,
        actor,
        manager,
      );
      const completedStops = stops.filter((stop) => TERMINAL_STOP_STATUSES.has(stop.status)).length;
      const nextStop =
        presentedStops.find((stop) => !TERMINAL_STOP_STATUSES.has(stop.status)) ||
        null;
      const vehicle = await this.getRouteVehicle(route, manager);

      manifestRoutes.push({
        routeRun: route,
        stops: presentedStops,
        nextStop,
        vehicle: vehicle
          ? {
              id: vehicle.id,
              make: vehicle.make,
              model: vehicle.model,
              licensePlate: vehicle.licensePlate,
              status: vehicle.status,
            }
          : null,
        // Route history is not authority to follow this vehicle after it is
        // reassigned. The manifest carries work/status, never live location.
        latestTelemetry: null,
        progress: {
          totalStops: stops.length,
          completedStops,
          remainingStops: Math.max(stops.length - completedStops, 0),
          nextStopId: nextStop?.id || null,
        },
        messageSummary: await this.getRouteMessageSummary(route.id, actor, manager),
      });
    }

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      driver: {
        id: effectiveDriver.id,
        firstName: effectiveDriver.firstName,
        lastName: effectiveDriver.lastName,
        email: effectiveDriver.email,
        phone: effectiveDriver.phone,
        currentVehicleId: effectiveDriver.currentVehicleId || null,
      },
      routes: manifestRoutes,
    };
  }
}
