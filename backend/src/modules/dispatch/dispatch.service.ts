import { assertRouteResourcesAvailable } from '../planning/route-reservation';
import { routeEventTime } from './route-event-time';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import {
  evaluateVehicleLoadFit,
  estimateJobLoad,
  getOptimizationObjectiveLabel,
  normalizeOptimizationObjective,
  type OptimizationObjective,
} from '../../../../shared/contracts';
import { Route, RouteStatus } from './entities/route.entity';
import { RouteWorkflowStatus } from './entities/route.entity';
import {
  RerouteAction,
  RerouteExceptionCategory,
  RerouteRequest,
} from './entities/reroute-request.entity';
import { DispatchEvent } from './entities/dispatch-event.entity';
import { RouteVersion, RouteVersionStatus } from './entities/route-version.entity';
import { RouteRunStop } from './entities/route-run-stop.entity';
import { StopEvent } from './entities/stop-event.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Job, JobStatus } from '../jobs/entities/job.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { assertOrganizationServiceActive } from '../organizations/service-access';
import { CreateRouteDto } from './dto/create-route.dto';
import { UpdateRouteDto } from './dto/update-route.dto';
import {
  ApplyRerouteDto,
  RequestRerouteDto,
  ReviewRerouteDto,
} from './dto/reroute.dto';
import {
  RoutingServiceRequest,
  RoutingServiceResponse,
  GlobalRoutingServiceRequest,
  GlobalRoutingServiceResponse,
  RouteInfo,
  OptimizeRequest,
  OptimizeResponse,
  OptimizeRouteOutput,
  DataQuality,
  OptimizationStatus,
  OptimizerHealth,
  OptimizerEvent,
} from './dto/routing-service.dto';
import { DispatchGateway } from './dispatch.gateway';
import {
  deriveWorkflowRouteStatus,
  isRouteTransitionAllowed,
  normalizeIncomingRouteStatus,
  normalizePlanningMetadata,
} from './dispatch-workflow';
import {
  buildRerouteImpactSummary,
  preserveDegradedOrSimulatedQuality,
  isDispatchBlockedByRerouteState,
} from './reroute-impact';
import { validateRerouteActionPayload } from './reroute-action-validation';
import { requireSolvedCargo, solvedCargoInputs } from './operational-cargo';
import { signatureInputs, signatureMismatch, transferSignatureInput } from '../jobs/signature-policy';
import { coversPickups } from '../jobs/solved-pickups';
import { canClaimJob, currentJobStops, deliveryAppointment, serviceMinutes } from '../jobs/current-job-stops';
import { assertSplitRouteConsistency, splitRouteJobIds } from './split-route';
import { resolveAuthenticatedOverrideIdentity, validateRerouteOverride } from './reroute-override';
import {
  buildRerouteAlternatives,
  evaluateRerouteConstraints,
} from './reroute-constraints';
import type {
  DispatchActorContext,
  PresentedRoute,
} from './dispatch.types';
import { DispatchEventsService } from './services/dispatch-events.service';
import { DispatchOptimizerStateService } from './services/dispatch-optimizer-state.service';
import { DispatchPresentationService } from './services/dispatch-presentation.service';
import { OptimizationJobLifecycleService } from './services/optimization-job-lifecycle.service';
import { RouteVersioningService } from './services/route-versioning.service';
import {
  resolveRoutingServiceUrl,
  routingServiceAuthHeaders,
} from '../../common/routing/routing-service-url.util';
import { summarizeOptimizeRequestForLog } from '../../common/routing/optimize-request-log.util';
import { optimizerBudgetError } from '../../common/routing/optimizer-budget.util';
import {
  assertRouteOperationallyVerified,
  hasVerifiedRoadNetworkOutput,
  hasVerifiedRoadNetworkRouteEvidence,
} from './route-quality';
import { reconcileRouteCompletion } from './route-completion';

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);
  private readonly routingServiceUrl: string;

  // Predefined color palette for route visualization
  private readonly routeColors = [
    '#FF5733', '#33FF57', '#3357FF', '#FF33A1', '#FFD700',
    '#00CED1', '#FF6347', '#32CD32', '#BA55D3', '#FF8C00',
    '#4169E1', '#DC143C', '#00FA9A', '#FF1493', '#1E90FF',
  ];

  private routeColorIndex = 0;

  constructor(
    @InjectRepository(Route)
    private readonly routeRepository: Repository<Route>,
    @InjectRepository(Vehicle)
    private readonly vehicleRepository: Repository<Vehicle>,
    @InjectRepository(Driver)
    private readonly driverRepository: Repository<Driver>,
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    @InjectRepository(RerouteRequest)
    private readonly rerouteRequestRepository: Repository<RerouteRequest>,
    @InjectRepository(DispatchEvent)
    private readonly dispatchEventRepository: Repository<DispatchEvent>,
    @InjectRepository(RouteVersion)
    private readonly routeVersionRepository: Repository<RouteVersion>,
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => DispatchGateway))
    private readonly dispatchGateway: DispatchGateway,
    private readonly optimizationJobs: OptimizationJobLifecycleService,
    private readonly dispatchEvents: DispatchEventsService,
    private readonly routePresentation: DispatchPresentationService,
    private readonly routeVersioning: RouteVersioningService,
    private readonly optimizerState: DispatchOptimizerStateService,
    @InjectRepository(RouteRunStop)
    private readonly routeRunStopRepository?: Repository<RouteRunStop>,
  ) {
    this.routingServiceUrl = resolveRoutingServiceUrl(this.configService);
  }

  private async ensureOrganizationScope(
    organizationId: string | null | undefined,
    vehicles: Vehicle[],
    jobs: Job[],
  ) {
    if (!organizationId) {
      return;
    }

    const orphanVehicles = vehicles.filter((vehicle) => !vehicle.organizationId);
    if (orphanVehicles.length > 0) {
      throw new BadRequestException('VEHICLES_WITHOUT_REVIEWED_ORGANIZATION_SCOPE');
    }
    const mismatchedVehicles = vehicles.filter(
      (vehicle) => vehicle.organizationId !== organizationId,
    );
    if (mismatchedVehicles.length > 0) {
      throw new BadRequestException('VEHICLES_OUTSIDE_ORGANIZATION_SCOPE');
    }

    const orphanJobs = jobs.filter((job) => !job.organizationId);
    if (orphanJobs.length > 0) {
      throw new BadRequestException('JOBS_WITHOUT_REVIEWED_ORGANIZATION_SCOPE');
    }
    const mismatchedJobs = jobs.filter(
      (job) => job.organizationId !== organizationId,
    );
    if (mismatchedJobs.length > 0) {
      throw new BadRequestException('JOBS_OUTSIDE_ORGANIZATION_SCOPE');
    }

  }

  private ensureValidRouteTransition(current: RouteStatus, next: RouteStatus) {
    if (isRouteTransitionAllowed(current, next)) {
      return;
    }
    throw new BadRequestException(
      `Invalid route transition: ${current} -> ${next}`,
    );
  }

  private async logDispatchEvent(event: {
    organizationId?: string | null;
    routeId?: string | null;
    source: 'optimizer' | 'reroute' | 'workflow' | 'system';
    level?: 'info' | 'warning' | 'error';
    code: string;
    message: string;
    aggregateType?: 'ROUTE' | 'JOB' | 'VEHICLE' | 'ROUTE_VERSION';
    aggregateId?: string | null;
    eventType?: string;
    actorUserId?: string | null;
    payload?: Record<string, any>;
    reasonCode?: string | null;
    action?: string | null;
    actor?: string | null;
    packId?: string | null;
  }, manager?: EntityManager) {
    let organizationId = event.organizationId;
    if (!organizationId && event.routeId) {
      const route = await (manager?.getRepository(Route) || this.routeRepository).findOne({
        where: { id: event.routeId },
        select: ['id', 'organizationId'] as any,
      });
      organizationId = route?.organizationId || null;
    }
    await this.dispatchEvents.log({ ...event, organizationId }, manager);
  }

  private getActorLabel(actor?: DispatchActorContext | null) {
    if (!actor) return null;
    return actor.email || actor.userId || null;
  }

  private getActorUserId(actor?: DispatchActorContext | null) {
    return actor?.userId || null;
  }

  private buildRouteVersionSnapshot(route: Route): Record<string, unknown> {
    return this.routePresentation.buildRouteVersionSnapshot(route);
  }

  private buildRouteVersionMetadata(
    version: Pick<RouteVersion, 'id' | 'versionNumber' | 'status' | 'publishedAt'>,
    extras: Record<string, unknown> = {},
  ) {
    return this.routeVersioning.buildRouteVersionMetadata(version, extras);
  }

  private async getNextRouteVersionNumber(
    routeId: string,
    organizationId?: string | null,
    manager?: EntityManager,
  ) {
    return this.routeVersioning.getNextRouteVersionNumber(routeId, organizationId, manager);
  }

  private async seedPublishedRouteVersion(
    route: Route,
    actor?: DispatchActorContext,
    manager?: EntityManager,
  ) {
    return this.routeVersioning.seedPublishedRouteVersion(route, actor, manager);
  }

  private async ensureRouteVersionBackfill(
    route: Route,
    actor?: DispatchActorContext,
    manager?: EntityManager,
  ): Promise<RouteVersion> {
    return this.routeVersioning.ensureRouteVersionBackfill(route, actor, manager);
  }

  private async ensurePlanningDraftVersion(
    route: Route,
    actor?: DispatchActorContext,
    mutationType?: string,
    manager?: EntityManager,
  ): Promise<RouteVersion> {
    return this.routeVersioning.ensurePlanningDraftVersion(
      route,
      actor,
      mutationType,
      manager,
    );
  }

  private async markOptimizerSuccess() {
    await this.optimizerState.markSuccess();
  }

  private async markOptimizerFailure(message: string) {
    await this.optimizerState.markFailure(message);
  }

  getOptimizerHealth(): OptimizerHealth {
    return this.optimizerState.getHealth();
  }

  getOptimizationJobs(limit = 100, actor?: DispatchActorContext) {
    if (!actor?.organizationId) {
      throw new ForbiddenException('Organization scope required');
    }
    return this.optimizationJobs.list(actor.organizationId, limit);
  }

  async getOptimizerEvents(limit = 50): Promise<OptimizerEvent[]> {
    return this.optimizerState.getEvents(limit);
  }

  async getDispatchTimeline(
    routeId?: string,
    limit = 100,
    filters: {
      reasonCode?: string;
      action?: string;
      actor?: string;
      source?: 'optimizer' | 'reroute' | 'workflow' | 'system';
      before?: string;
      packId?: string;
    } = {},
    actor?: DispatchActorContext,
  ): Promise<DispatchEvent[]> {
    if (!actor?.organizationId) {
      throw new ForbiddenException('Organization scope required');
    }
    if (routeId) {
      await this.findOne(routeId, actor);
    }
    return this.dispatchEvents.getTimeline(
      actor.organizationId,
      routeId,
      limit,
      filters,
    );
  }

  presentRoute(route: Route): PresentedRoute {
    return this.routePresentation.presentRoute(route);
  }

  private normalizeRouteStatus(status: string | RouteStatus): RouteStatus {
    const normalized = normalizeIncomingRouteStatus(status);
    if (!Object.values(RouteStatus).includes(normalized)) {
      throw new BadRequestException(
        `Unsupported route status: ${status}`,
      );
    }
    return normalized;
  }

  private syncPersistedWorkflowStatus(route: Route) {
    const nextWorkflow = deriveWorkflowRouteStatus(
      route.status,
      this.getRouteDataQualityFromRouteData(route.routeData),
      Boolean(route.routeData?.rerouting),
    );
    route.workflowStatus = nextWorkflow as RouteWorkflowStatus;
  }

  private buildRouteSnapshot(route: Route) {
    return this.routePresentation.buildRouteSnapshot(route);
  }

  private getRouteDataQualityFromRouteData(
    routeData: any,
  ): DataQuality {
    const value = routeData?.data_quality;
    if (value === 'degraded' || value === 'simulated') return value;
    return 'live';
  }

  private getOptimizationStatusFromRouteData(
    routeData: any,
  ): OptimizationStatus {
    const value = routeData?.optimization_status;
    if (value === 'degraded' || value === 'failed') return value;
    return 'optimized';
  }

  private hasVerifiedRoadNetworkEvidence(value: {
    data_quality?: unknown;
    optimization_status?: unknown;
    is_fallback?: unknown;
    planner_diagnostics?: unknown;
  }): boolean {
    return hasVerifiedRoadNetworkOutput(value);
  }

  private rejectUnverifiedOptimizerOutput(value: Parameters<DispatchService['hasVerifiedRoadNetworkEvidence']>[0]) {
    if (!this.hasVerifiedRoadNetworkEvidence(value)) {
      throw new BadRequestException(
        'ROUTE_QUALITY_NOT_DISPATCHABLE: Estimated, fallback, simulated, or unverified route output is draft-only and cannot be published or dispatched.',
      );
    }
  }

  private requireVerifiedRouteForOperation(route: Route) {
    assertRouteOperationallyVerified(route.routeData);
  }

  /** Save published routes and claim their jobs as one tenant-scoped operation. */
  private async persistOptimizedRoutes(
    routes: Route[],
    organizationId: string | null | undefined,
    actor?: DispatchActorContext,
  ): Promise<Route[]> {
    if (!organizationId) {
      throw new BadRequestException('ROUTE_ORGANIZATION_REQUIRED');
    }
    const jobIds = routes.flatMap((route) => route.jobIds);
    if (jobIds.length === 0 || new Set(jobIds).size !== jobIds.length ||
      routes.some((route) => route.organizationId !== organizationId ||
        !hasVerifiedRoadNetworkRouteEvidence(route.routeData))) {
      throw new BadRequestException('ROUTE_QUALITY_OR_JOB_SET_INVALID');
    }

    return this.routeRepository.manager.transaction(async (manager) => {
      // The operator's suspension transaction takes this same organization
      // lock first. Check access while it is held so a queued worker cannot
      // publish a route after suspension commits.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new ForbiddenException('Customer service is unavailable');
      await assertOrganizationServiceActive(manager, organizationId);
      const jobs = await manager.getRepository(Job).createQueryBuilder('job')
        .where('job.id IN (:...jobIds)', { jobIds })
        .andWhere('job.organization_id = :organizationId', { organizationId })
        .orderBy('job.id', 'ASC')
        .setLock('pessimistic_write')
        .getMany();
      if (jobs.length !== jobIds.length || !jobs.every(canClaimJob)) {
        throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
      }

      const savedRoutes: Route[] = [];
      const jobsById = new Map(jobs.map((job) => [job.id, job]));
      for (const route of routes) {
        requireSolvedCargo(route.jobIds.map((id) => jobsById.get(id)!), route.routeData?.cargoInputs);
        // The legacy optimizer represents one delivery per job. Never flatten a pickup
        // and delivery into one stop or publish without the decision seen by the solver.
        const solved = route.routeData?.solvedSignatureIds as Record<string, string | null> | undefined;
        const ordered = route.jobIds.map(id => jobsById.get(id)!);
        if (ordered.some(j => j.pickupAddress || !j.signaturePolicy?.id ||
            typeof j.signaturePolicy.delivery !== 'boolean' || j.signaturePolicy.pickup !== undefined ||
            j.signaturePolicy.id !== solved?.[j.id])) {
          throw new BadRequestException('SIGNATURE_REVIEW_REQUIRED: Review signatures in Jobs and solve in Planning.');
        }
        const solvedStops = route.routeData?.route;
        if (!Array.isArray(solvedStops) || solvedStops.length !== ordered.length ||
            ordered.some((job, index) => {
              const stop = solvedStops[index];
              return stop?.job_id !== job.id || !job.deliveryLocation ||
                stop.solvedAppointment !== deliveryAppointment(job) ||
                stop.location?.latitude !== job.deliveryLocation.lat ||
                stop.location?.longitude !== job.deliveryLocation.lng;
            })) {
          throw new BadRequestException('STOP_REOPTIMIZATION_REQUIRED');
        }
        const byJob = await currentJobStops(manager, ordered, organizationId);
        const inputs = signatureInputs(ordered, byJob);
        if (ordered.some(j => !inputs[j.id])) throw new BadRequestException('SIGNATURE_REVIEW_REQUIRED');
        route.routeData = { ...route.routeData, signatureInputs: inputs };
        const savedRoute = await manager.getRepository(Route).save(route);
        await manager.getRepository(RouteRunStop).save(ordered.map((job, index) => ({
          organizationId, routeId: savedRoute.id, jobId: job.id, jobStopId: inputs[job.id].delivery,
          stopSequence: index + 1, status: 'PENDING' as const, proofRequired: job.signaturePolicy!.delivery,
        })));
        await this.seedPublishedRouteVersion(savedRoute, actor, manager);
        const claim = await manager.getRepository(Job).createQueryBuilder()
          .update()
          .set({ status: JobStatus.ASSIGNED, assignedRouteId: savedRoute.id })
          .where('id IN (:...ids)', { ids: savedRoute.jobIds })
          .andWhere('organization_id = :organizationId', { organizationId })
          .andWhere('assigned_route_id IS NULL')
          .andWhere('archived_at IS NULL')
          .andWhere('status IN (:...statuses)', { statuses: [JobStatus.PENDING, JobStatus.UNSCHEDULED] })
          .execute();
        if (claim.affected !== savedRoute.jobIds.length) {
          throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
        }
        savedRoutes.push(savedRoute);
      }
      return savedRoutes;
    });
  }

  private computeImpactSummary(beforeSnapshot: any, afterSnapshot: any) {
    return buildRerouteImpactSummary(beforeSnapshot, afterSnapshot);
  }

  private async loadJobsByIds(jobIds: string[], organizationId?: string): Promise<Job[]> {
    if (!Array.isArray(jobIds) || jobIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(jobIds));
    return this.jobRepository.find({
      where: { id: In(uniqueIds), ...(organizationId ? { organizationId } : {}) },
    });
  }

  private async computeRerouteConstraintDiagnostics(params: {
    route: Route;
    action: RerouteAction;
    payload: Record<string, any>;
    beforeSnapshot: any;
    afterSnapshot: any;
  }) {
    const impactedIds = Array.from(
      new Set([
        ...(Array.isArray(params.beforeSnapshot?.jobIds) ? params.beforeSnapshot.jobIds : []),
        ...(Array.isArray(params.afterSnapshot?.jobIds) ? params.afterSnapshot.jobIds : []),
      ]),
    );
    const scope = params.route.organizationId ? { organizationId: params.route.organizationId } : {};
    const [jobs, vehicle, driver] = await Promise.all([
      this.loadJobsByIds(impactedIds, params.route.organizationId),
      params.route.vehicleId
        ? this.vehicleRepository.findOne({ where: { id: params.route.vehicleId, ...scope } })
        : Promise.resolve(null),
      params.route.driverId
        ? this.driverRepository.findOne({ where: { id: params.route.driverId, ...scope } })
        : Promise.resolve(null),
    ]);
    // A referenced but unavailable resource must not silently become an
    // unconstrained plan merely because its private details were filtered out.
    if (params.route.vehicleId && !vehicle) throw new NotFoundException('Vehicle not found');
    if (params.route.driverId && !driver) throw new NotFoundException('Driver not found');
    const targetRoute =
      params.action === 'reassign_stop_to_route' && typeof params.payload?.targetRouteId === 'string'
        ? await this.routeRepository.findOne({ where: { id: params.payload.targetRouteId, ...scope } })
        : null;

    return evaluateRerouteConstraints({
      route: params.route,
      action: params.action,
      payload: params.payload,
      beforeSnapshot: params.beforeSnapshot,
      afterSnapshot: params.afterSnapshot,
      jobs,
      vehicle,
      driver,
      targetRoute,
    });
  }

  /**
   * Get next available route color
   */
  private getNextRouteColor(): string {
    const color = this.routeColors[this.routeColorIndex];
    this.routeColorIndex = (this.routeColorIndex + 1) % this.routeColors.length;
    return color;
  }

  /**
   * Generate polyline from job locations
   * If routing service provides polyline, use it; otherwise create from job coordinates
   */
  private async generatePolyline(
    jobIds: string[],
    routingResponse: RoutingServiceResponse,
    organizationId?: string,
  ): Promise<any> {
    // Check if routing service returned polyline geometry
    if (routingResponse.polyline) {
      return routingResponse.polyline;
    }

    // Otherwise, generate simple polyline from job locations
    const jobs = await this.loadJobsByIds(jobIds, organizationId);
    if (organizationId && jobs.length !== new Set(jobIds).size) {
      throw new NotFoundException('One or more jobs not found');
    }

    const coordinates = [];
    for (const job of jobs) {
      // Add pickup location
      if (job.pickupLocation) {
        coordinates.push([job.pickupLocation.lng, job.pickupLocation.lat]);
      }
      // Add delivery location
      if (job.deliveryLocation) {
        coordinates.push([job.deliveryLocation.lng, job.deliveryLocation.lat]);
      }
    }

    // Return as GeoJSON LineString
    return {
      type: 'LineString',
      coordinates,
    };
  }

  /**
   * Build a deterministic fallback route when the routing service is unavailable.
   */
  private buildFallbackRouteResponse(
    jobIds: string[],
    reason: string,
    objective: OptimizationObjective,
  ): RoutingServiceResponse {
    const now = Date.now();
    const fallbackRoute = jobIds.map((jobId, index) => ({
      job_id: jobId,
      sequence: index,
      location: {
        latitude: 0,
        longitude: 0,
      },
      estimated_arrival: new Date(now + (index + 1) * 20 * 60 * 1000).toISOString(),
      time_window_start: new Date(now).toISOString(),
      time_window_end: new Date(now + 8 * 60 * 60 * 1000).toISOString(),
      priority: 0,
    }));

    return {
      success: true,
      route: fallbackRoute,
      total_distance_km: Number((jobIds.length * 8).toFixed(2)),
      total_duration_minutes: jobIds.length * 20,
      num_jobs: jobIds.length,
      vehicle_start_location: {
        latitude: 0,
        longitude: 0,
      },
      polyline: null,
      error: reason,
      optimization_status: 'degraded',
      data_quality: 'simulated',
      is_fallback: true,
      fallback_reason: reason,
      warnings: ['Fallback planner output is simulated.'],
      dropped_jobs: [],
      planner_diagnostics: {
        objective_used: objective,
        objective_label: getOptimizationObjectiveLabel(objective),
      },
    };
  }

  /**
   * Build fallback global routing (round-robin) when optimization service fails.
   */
  private buildFallbackGlobalRoutingResponse(
    vehicleIds: string[],
    jobIds: string[],
    reason: string,
    objective: OptimizationObjective,
  ): GlobalRoutingServiceResponse {
    if (vehicleIds.length === 0) {
      return {
        success: true,
        routes: {},
        unassigned_jobs: jobIds,
        error: reason,
        optimization_status: 'failed',
        data_quality: 'degraded',
        is_fallback: true,
        fallback_reason: reason,
        warnings: ['No vehicles available; all jobs are unassigned.'],
        planner_diagnostics: {
          objective_used: objective,
          objective_label: getOptimizationObjectiveLabel(objective),
        },
      };
    }

    const now = Date.now();
    const routes: GlobalRoutingServiceResponse['routes'] = {};

    vehicleIds.forEach((vehicleId) => {
      routes[vehicleId] = {
        route: [],
        total_distance_km: 0,
        total_duration_minutes: 0,
        num_jobs: 0,
        vehicle_start_location: {
          latitude: 0,
          longitude: 0,
        },
        data_quality: 'simulated',
        optimization_status: 'degraded',
        warnings: ['Round-robin fallback assignment was used.'],
        dropped_jobs: [],
        planner_diagnostics: {
          objective_used: objective,
          objective_label: getOptimizationObjectiveLabel(objective),
        },
      };
    });

    jobIds.forEach((jobId, index) => {
      const vehicleId = vehicleIds[index % vehicleIds.length];
      const currentRoute = routes[vehicleId];

      currentRoute.route.push({
        job_id: jobId,
        sequence: currentRoute.route.length,
        location: {
          latitude: 0,
          longitude: 0,
        },
        estimated_arrival: new Date(
          now + (currentRoute.route.length + 1) * 20 * 60 * 1000,
        ).toISOString(),
        time_window_start: new Date(now).toISOString(),
        time_window_end: new Date(now + 8 * 60 * 60 * 1000).toISOString(),
        priority: 0,
      });
    });

    Object.values(routes).forEach((route) => {
      route.num_jobs = route.route.length;
      route.total_distance_km = Number((route.num_jobs * 8).toFixed(2));
      route.total_duration_minutes = route.num_jobs * 20;
    });

    return {
      success: true,
      routes,
      unassigned_jobs: [],
      error: reason,
      optimization_status: 'degraded',
      data_quality: 'simulated',
      is_fallback: true,
      fallback_reason: reason,
      warnings: ['Fallback global planner output is simulated.'],
      planner_diagnostics: {
        objective_used: objective,
        objective_label: getOptimizationObjectiveLabel(objective),
      },
    };
  }

  private getVehicleCoordinates(vehicle: Vehicle) {
    const lat = Number(vehicle.currentLocation?.lat);
    const lng = Number(vehicle.currentLocation?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new BadRequestException(
        `Vehicle ${vehicle.id} does not have valid current coordinates.`,
      );
    }
    return { lat, lng };
  }

  private getJobCoordinates(job: Job) {
    const lat = Number(job.deliveryLocation?.lat);
    const lng = Number(job.deliveryLocation?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new BadRequestException(
        `Job ${job.id} does not have valid delivery coordinates.`,
      );
    }
    return { lat, lng };
  }

  private mapJobPriority(priority?: string) {
    switch (String(priority || '').toLowerCase()) {
      case 'urgent':
        return 1;
      case 'high':
        return 2;
      case 'low':
        return 4;
      default:
        return 3;
    }
  }

  private getDefaultOptimizationObjective(): OptimizationObjective {
    return normalizeOptimizationObjective(
      this.configService.get<string>('ROUTE_OPTIMIZATION_DEFAULT_OBJECTIVE') ||
        'distance',
    );
  }

  private resolveOptimizationObjective(
    value?: string | null,
  ): OptimizationObjective {
    return normalizeOptimizationObjective(value || this.getDefaultOptimizationObjective());
  }

  private buildOptimizeRequest(
    vehicles: Vehicle[],
    jobs: Job[],
    objective?: string | null,
    drivers: Driver[] = [],
  ): OptimizeRequest {
    const objectiveUsed = this.resolveOptimizationObjective(objective);
    const driverByVehicleId = new Map(
      drivers
        .filter((driver) => driver.currentVehicleId)
        .map((driver) => [driver.currentVehicleId as string, driver]),
    );
    return {
      plan_date: new Date().toISOString(),
      objective: objectiveUsed,
      vehicles: vehicles.map((vehicle) => {
        const start = this.getVehicleCoordinates(vehicle);
        const driver = driverByVehicleId.get(vehicle.id) || null;
        const emptyFit = evaluateVehicleLoadFit({ vehicle, driver, jobs: [] });
        return {
          id: vehicle.id,
          start_lat: start.lat,
          start_lng: start.lng,
          capacity_weight: Number(vehicle.capacityWeightKg || 999999),
          capacity_volume: Number(vehicle.capacityVolumeM3 || 999999),
          capacity_pallet_positions: emptyFit.limits.palletPositions || 0,
          driver_id: driver?.id || null,
          max_route_minutes: Number(vehicle.metadata?.maxRouteMinutes || 480),
        };
      }),
      stops: jobs.map((job) => {
        const location = this.getJobCoordinates(job);
        const demand = estimateJobLoad({
          weight: job.weight,
          volume: job.volume,
          quantity: job.quantity,
          routingRequirements: job.routingRequirements,
        });
        const eligibleFits = vehicles
          .map((vehicle) => ({
            vehicle,
            fit: evaluateVehicleLoadFit({
              vehicle,
              driver: driverByVehicleId.get(vehicle.id) || null,
              jobs: [job],
            }),
          }))
          .filter(({ fit }) => fit.fits);
        return {
          id: job.id,
          lat: location.lat,
          lng: location.lng,
          service_minutes: serviceMinutes(job, false),
          tw_start: job.timeWindowStart?.toISOString(),
          tw_end: job.timeWindowEnd?.toISOString(),
          priority: this.mapJobPriority(job.priority),
          weight: Number(demand.totalWeightKg || 0),
          volume: Number(demand.totalVolumeM3 || 0),
          locked_vehicle_id:
            typeof job.assignedRouteId === 'string' && job.assignedRouteId.length > 0
              ? null
              : null,
          allowed_vehicle_ids: eligibleFits.map(({ vehicle }) => vehicle.id),
          pallet_positions: eligibleFits.length
            ? Math.min(
                ...eligibleFits.map(({ fit }) => fit.totals.floorPositionsNeeded),
              )
            : 0,
          sequence_constraint: job.routingRequirements?.sequence?.position || 'any',
        };
      }),
    };
  }

  private mapOptimizeRouteToLegacy(
    route: OptimizeRouteOutput,
    vehicle: Vehicle,
    jobsById: Map<string, Job>,
    warnings: string[],
    droppedJobIds: string[],
    objectiveUsed: OptimizationObjective,
    provenance: OptimizeResponse['provenance'],
  ): RouteInfo {
    const start = this.getVehicleCoordinates(vehicle);
    return {
      solvedSignatureIds: Object.fromEntries(route.ordered_stops.map(({ stop_id }) =>
        [stop_id, jobsById.get(stop_id)?.signaturePolicy?.id ?? null])),
      cargoInputs: solvedCargoInputs(route.ordered_stops.flatMap((stop) => {
        const job = jobsById.get(stop.stop_id);
        return job ? [job] : [];
      })),
      route: route.ordered_stops.map((stop) => {
        const job = jobsById.get(stop.stop_id);
        const location = job ? this.getJobCoordinates(job) : { lat: 0, lng: 0 };
        return {
          job_id: stop.stop_id,
          solvedAppointment: job && deliveryAppointment(job),
          sequence: stop.sequence,
          location: {
            latitude: location.lat,
            longitude: location.lng,
          },
          estimated_arrival:
            stop.eta || job?.timeWindowStart?.toISOString() || new Date().toISOString(),
          time_window_start:
            job?.timeWindowStart?.toISOString() || new Date().toISOString(),
          time_window_end:
            job?.timeWindowEnd?.toISOString() || new Date().toISOString(),
          priority: this.mapJobPriority(job?.priority),
        };
      }),
      total_distance_km: Number((route.total_distance_m / 1000).toFixed(2)),
      total_duration_minutes: Number((route.total_duration_s / 60).toFixed(2)),
      num_jobs: route.ordered_stops.length,
      vehicle_start_location: {
        latitude: start.lat,
        longitude: start.lng,
      },
      data_quality: provenance.fallback_used ? 'degraded' : 'live',
      optimization_status: provenance.fallback_used ? 'degraded' : 'optimized',
      warnings,
      dropped_jobs: droppedJobIds,
      planner_diagnostics: {
        objective_used: objectiveUsed,
        objective_label: getOptimizationObjectiveLabel(objectiveUsed),
        provenance,
      },
    };
  }

  private async callOptimizerV2(
    request: OptimizeRequest,
    organizationId?: string | null,
  ): Promise<OptimizeResponse> {
    const budgetError = optimizerBudgetError(request.vehicles.length, request.stops.length);
    if (budgetError) {
      throw new BadRequestException(`OPTIMIZER_BUDGET_EXCEEDED: ${budgetError}`);
    }
    const requestUrl = `${this.routingServiceUrl}/optimize`;
    this.logger.log(
      `[ROUTING:REQUEST] Calling routing service v2 at ${requestUrl} for ${request.vehicles.length} vehicles and ${request.stops.length} stops`,
    );
    this.logger.debug(
      `[ROUTING:REQUEST] Payload summary: ${JSON.stringify(
        summarizeOptimizeRequestForLog(request),
      )}`,
    );

    const startTime = Date.now();
    const response: any = await firstValueFrom(
      this.httpService.post<OptimizeResponse>(requestUrl, request, {
        timeout: 60_000,
        headers: routingServiceAuthHeaders(this.configService, organizationId),
      }) as any,
    );

    const duration = Date.now() - startTime;
    const data = response?.data as OptimizeResponse;
    this.logger.log(
      `[ROUTING:RESPONSE] v2 received response in ${duration}ms with ${data?.routes?.length || 0} routes`,
    );

    if (!data || !Array.isArray(data.routes)) {
      throw new BadRequestException(
        'ROUTING_SERVICE_EMPTY_RESPONSE: Routing service returned an invalid optimize response',
      );
    }
    await this.markOptimizerSuccess();
    return data;
  }

  /**
   * Call the Python routing-service to optimize route
   */
  async callRoutingService(
    vehicleId: string,
    jobIds: string[],
    objective?: string | null,
    organizationId?: string,
  ): Promise<RoutingServiceResponse> {
    const budgetError = optimizerBudgetError(1, jobIds.length);
    if (budgetError) {
      throw new BadRequestException(`OPTIMIZER_BUDGET_EXCEEDED: ${budgetError}`);
    }
    const requestUrl = `${this.routingServiceUrl}/optimize`;
    const objectiveUsed = this.resolveOptimizationObjective(objective);
    // Ownership failures must not become successful simulated plans in the
    // optimizer availability fallback below. Re-read with the route's scope.
    let scopedVehicle: Vehicle | null = null;
    let scopedJobs: Job[] | null = null;
    if (organizationId) {
      [scopedVehicle, scopedJobs] = await Promise.all([
        this.vehicleRepository.findOne({ where: { id: vehicleId, organizationId } }),
        this.loadJobsByIds(jobIds, organizationId),
      ]);
      if (!scopedVehicle) throw new NotFoundException('Vehicle not found');
      if (scopedJobs.length !== new Set(jobIds).size) throw new NotFoundException('One or more jobs not found');
    }
    try {
      const vehicle = scopedVehicle || await this.vehicleRepository.findOne({
        where: { id: vehicleId },
      });
      if (!vehicle) {
        throw new NotFoundException(`Vehicle ${vehicleId} not found`);
      }
      const jobs = scopedJobs || await this.jobRepository.findByIds(jobIds);
      if (jobs.length !== jobIds.length) {
        throw new BadRequestException('ROUTING_SERVICE_ERROR: Some jobs were not found');
      }

      const drivers = await this.driverRepository.find({
        where: {
          currentVehicleId: vehicle.id,
          ...(vehicle.organizationId ? { organizationId: vehicle.organizationId } : {}),
        },
      });
      const optimizeResponse = await this.callOptimizerV2(
        this.buildOptimizeRequest([vehicle], jobs, objectiveUsed, drivers),
        organizationId || vehicle.organizationId,
      );
      const optimizedRoute = optimizeResponse.routes.find(
        (route) => route.vehicle_id === vehicleId,
      );

      if (!optimizedRoute || optimizedRoute.ordered_stops.length === 0) {
        throw new BadRequestException(
          'ROUTING_OPTIMIZATION_FAILED: No feasible route returned for the requested vehicle',
        );
      }

      const jobsById = new Map(jobs.map((job) => [job.id, job]));
      const mapped = this.mapOptimizeRouteToLegacy(
        optimizedRoute,
        vehicle,
        jobsById,
        optimizeResponse.warnings || [],
        optimizeResponse.unassigned_stop_ids || [],
        optimizeResponse.objective_used || objectiveUsed,
        optimizeResponse.provenance,
      );

      return {
        success: true,
        route: mapped.route,
        cargoInputs: mapped.cargoInputs,
        solvedSignatureIds: mapped.solvedSignatureIds,
        total_distance_km: mapped.total_distance_km,
        total_duration_minutes: mapped.total_duration_minutes,
        num_jobs: mapped.num_jobs,
        vehicle_start_location: mapped.vehicle_start_location,
        optimization_status: mapped.optimization_status,
        data_quality: mapped.data_quality,
        warnings: mapped.warnings,
        dropped_jobs: mapped.dropped_jobs,
        planner_diagnostics: mapped.planner_diagnostics,
      };
    } catch (error) {
      let errorCode = 'ROUTING_SERVICE_ERROR';
      let errorMessage = error.message;

      if (error.code === 'ECONNREFUSED') {
        errorCode = 'ROUTING_SERVICE_UNAVAILABLE';
        errorMessage = `Routing service is not running at ${this.routingServiceUrl}`;
      } else if (error.code === 'ETIMEDOUT' || error.message?.includes('timeout')) {
        errorCode = 'ROUTING_SERVICE_TIMEOUT';
        errorMessage = `Routing service timed out after 30 seconds`;
      } else if (error.response?.status === 404) {
        errorCode = 'ROUTING_ENDPOINT_NOT_FOUND';
        errorMessage = `Routing endpoint ${requestUrl} not found`;
      } else if (error.response?.status >= 500) {
        errorCode = 'ROUTING_SERVICE_INTERNAL_ERROR';
        errorMessage = `Routing service internal error: ${error.response?.data?.message || error.message}`;
      }

      this.logger.error(
        `[ROUTING:ERROR] ${errorCode}: ${errorMessage}`,
        error.stack,
      );
      await this.markOptimizerFailure(`${errorCode}: ${errorMessage}`);
      this.logger.warn(
        `[ROUTING:FALLBACK] Using fallback sequential routing for ${jobIds.length} jobs due to ${errorCode}`,
      );
      return this.buildFallbackRouteResponse(
        jobIds,
        `${errorCode}: ${errorMessage}`,
        objectiveUsed,
      );
    }
  }

  /**
   * Call the Python routing-service to optimize global multi-vehicle routes
   */
  async callGlobalRoutingService(
    vehicleIds: string[],
    jobIds: string[],
    objective?: string | null,
    organizationId?: string,
  ): Promise<GlobalRoutingServiceResponse> {
    const budgetError = optimizerBudgetError(vehicleIds.length, jobIds.length);
    if (budgetError) {
      throw new BadRequestException(`OPTIMIZER_BUDGET_EXCEEDED: ${budgetError}`);
    }
    const requestUrl = `${this.routingServiceUrl}/optimize`;
    const objectiveUsed = this.resolveOptimizationObjective(objective);
    const vehicles = organizationId
      ? await this.vehicleRepository.find({ where: { id: In(vehicleIds), organizationId } })
      : await this.vehicleRepository.findByIds(vehicleIds);
    const jobs = organizationId
      ? await this.loadJobsByIds(jobIds, organizationId)
      : await this.jobRepository.findByIds(jobIds);
    if (vehicles.length !== new Set(vehicleIds).size) {
      throw new NotFoundException('One or more vehicles not found');
    }
    if (jobs.length !== new Set(jobIds).size) {
      throw new NotFoundException('One or more jobs not found');
    }
    try {

      const assignedDrivers = await this.driverRepository.find({
        where: {
          currentVehicleId: In(vehicles.map((vehicle) => vehicle.id)),
          ...(vehicles[0]?.organizationId
            ? { organizationId: vehicles[0].organizationId }
            : {}),
        },
      });
      const optimizeResponse = await this.callOptimizerV2(
        this.buildOptimizeRequest(vehicles, jobs, objectiveUsed, assignedDrivers),
        organizationId || vehicles[0]?.organizationId,
      );
      const jobsById = new Map(jobs.map((job) => [job.id, job]));
      const vehiclesById = new Map(vehicles.map((vehicle) => [vehicle.id, vehicle]));
      const routes: Record<string, RouteInfo> = {};

      for (const route of optimizeResponse.routes) {
        const vehicle = vehiclesById.get(route.vehicle_id);
        if (!vehicle) continue;
        routes[route.vehicle_id] = this.mapOptimizeRouteToLegacy(
          route,
          vehicle,
          jobsById,
          optimizeResponse.warnings || [],
          optimizeResponse.unassigned_stop_ids || [],
          optimizeResponse.objective_used || objectiveUsed,
          optimizeResponse.provenance,
        );
      }

      return {
        success: true,
        routes,
        unassigned_jobs: optimizeResponse.unassigned_stop_ids || [],
        optimization_status: optimizeResponse.provenance.fallback_used
          ? 'degraded'
          : 'optimized',
        data_quality: optimizeResponse.provenance.fallback_used
          ? 'degraded'
          : 'live',
        warnings: optimizeResponse.warnings || [],
        planner_diagnostics: {
          objective_used: optimizeResponse.objective_used || objectiveUsed,
          objective_label: getOptimizationObjectiveLabel(
            optimizeResponse.objective_used || objectiveUsed,
          ),
          unassigned_reasons: optimizeResponse.unassigned_reasons || {},
          provenance: optimizeResponse.provenance,
        },
      };
    } catch (error) {
      let errorCode = 'ROUTING_SERVICE_ERROR';
      let errorMessage = error.message;

      if (error.code === 'ECONNREFUSED') {
        errorCode = 'ROUTING_SERVICE_UNAVAILABLE';
        errorMessage = `Routing service is not running at ${this.routingServiceUrl}`;
      } else if (error.code === 'ETIMEDOUT' || error.message?.includes('timeout')) {
        errorCode = 'ROUTING_SERVICE_TIMEOUT';
        errorMessage = `Routing service timed out after 60 seconds`;
      } else if (error.response?.status === 404) {
        errorCode = 'ROUTING_ENDPOINT_NOT_FOUND';
        errorMessage = `Routing endpoint ${requestUrl} not found`;
      } else if (error.response?.status >= 500) {
        errorCode = 'ROUTING_SERVICE_INTERNAL_ERROR';
        errorMessage = `Routing service internal error: ${error.response?.data?.message || error.message}`;
      }

      this.logger.error(`[ROUTING:ERROR] ${errorCode}: ${errorMessage}`, error.stack);
      await this.markOptimizerFailure(`${errorCode}: ${errorMessage}`);
      this.logger.warn(
        `[ROUTING:FALLBACK] Using fallback round-robin global routing for ${jobIds.length} jobs due to ${errorCode}`,
      );
      return this.buildFallbackGlobalRoutingResponse(
        vehicleIds,
        jobIds,
        `${errorCode}: ${errorMessage}`,
        objectiveUsed,
      );
    }
  }

  /**
   * Create global routes with optimization for multiple vehicles
   */
  async createGlobalRoutes(
    dto: { vehicleIds: string[]; jobIds: string[]; objective?: string | null },
    actor?: DispatchActorContext,
  ): Promise<{
    routes: Route[];
    optimizationStatus: OptimizationStatus;
    dataQuality: DataQuality;
    droppedJobIds: string[];
    warnings: string[];
    optimizerHealth: OptimizerHealth;
  }> {
    const objectiveUsed = this.resolveOptimizationObjective(dto.objective);
    const startTime = Date.now();
    this.logger.log(`[ROUTE:CREATE_GLOBAL] Starting global route creation for ${dto.vehicleIds.length} vehicles and ${dto.jobIds.length} jobs`);

    // Step 1: Validate vehicles exist
    const vehicles = actor?.organizationId
      ? await this.vehicleRepository.find({ where: { id: In(dto.vehicleIds), organizationId: actor.organizationId } })
      : await this.vehicleRepository.findByIds(dto.vehicleIds);
    if (vehicles.length !== dto.vehicleIds.length) {
      throw new BadRequestException(`VEHICLES_NOT_FOUND: Some vehicles were not found.`);
    }

    // Step 2: Validate jobs exist and are pending
    const jobs = actor?.organizationId
      ? await this.loadJobsByIds(dto.jobIds, actor.organizationId)
      : await this.jobRepository.findByIds(dto.jobIds);
    if (jobs.length !== dto.jobIds.length) {
      throw new BadRequestException(`JOBS_NOT_FOUND: Some jobs were not found.`);
    }

    const nonPendingJobs = jobs.filter(
      (job) => ![JobStatus.PENDING, JobStatus.UNSCHEDULED].includes(job.status),
    );
    if (nonPendingJobs.length > 0) {
      throw new BadRequestException(`JOBS_INVALID_STATUS: Some jobs are not in 'pending' status.`);
    }

    // Step 3: Call global routing service
    const organizationId =
      actor?.organizationId ||
      vehicles[0]?.organizationId ||
      jobs[0]?.organizationId ||
      null;
    await this.ensureOrganizationScope(organizationId, vehicles, jobs);

    const optimizationJob = this.optimizationJobs.create({
      kind: 'global-route',
      objective: objectiveUsed,
      organizationId: organizationId || undefined,
      vehicleIds: dto.vehicleIds,
      jobIds: dto.jobIds,
      metrics: {
        objective: objectiveUsed,
        objectiveLabel: getOptimizationObjectiveLabel(objectiveUsed),
      },
    });
    this.optimizationJobs.update(optimizationJob.id, 'running');

    let routingResponse: GlobalRoutingServiceResponse;
    try {
      routingResponse = await this.callGlobalRoutingService(
        dto.vehicleIds,
        dto.jobIds,
        objectiveUsed,
        organizationId || undefined,
      );
    } catch (error: any) {
      this.optimizationJobs.update(optimizationJob.id, 'failed', {
        error: error?.message || 'global optimization failed',
      });
      throw error;
    }

    const assignedRouteInfos = Object.values(routingResponse.routes).filter(
      (routeInfo) => routeInfo.route.length > 0,
    );
    if (assignedRouteInfos.some((routeInfo) => !this.hasVerifiedRoadNetworkEvidence({
      data_quality: routeInfo.data_quality || routingResponse.data_quality,
      optimization_status: routeInfo.optimization_status || routingResponse.optimization_status,
      is_fallback: routingResponse.is_fallback === true,
      planner_diagnostics: routeInfo.planner_diagnostics || routingResponse.planner_diagnostics,
    }))) {
      this.optimizationJobs.update(optimizationJob.id, 'failed', {
        error: 'ROUTE_QUALITY_NOT_DISPATCHABLE',
      });
      throw new BadRequestException(
        'ROUTE_QUALITY_NOT_DISPATCHABLE: Estimated, fallback, simulated, or unverified route output is draft-only and cannot be published or dispatched.',
      );
    }

    const preparedRoutes: Route[] = [];

    // Step 4: Create individual route entities
    for (const [vehicleId, routeInfo] of Object.entries(routingResponse.routes)) {
      if (routeInfo.route.length === 0) continue; // Skip vehicles that weren't assigned any jobs

      const optimizedJobIds = routeInfo.route.map((r) => r.job_id);
      const polyline = await this.generatePolyline(optimizedJobIds, { polyline: null } as any);
      const color = this.getNextRouteColor();

      const routeEntity = this.routeRepository.create({
        organizationId: organizationId || undefined,
        vehicleId,
        driverId: null, // assigned later
        jobIds: optimizedJobIds,
        routeData: {
          success: true,
          route: routeInfo.route,
          cargoInputs: routeInfo.cargoInputs,
          solvedSignatureIds: routeInfo.solvedSignatureIds,
          total_distance_km: routeInfo.total_distance_km,
          total_duration_minutes: routeInfo.total_duration_minutes,
          num_jobs: routeInfo.num_jobs,
          vehicle_start_location: routeInfo.vehicle_start_location,
          data_quality: routeInfo.data_quality || routingResponse.data_quality || 'live',
          optimization_status:
            routeInfo.optimization_status || routingResponse.optimization_status || 'optimized',
          warnings: routeInfo.warnings || routingResponse.warnings || [],
          dropped_jobs: routeInfo.dropped_jobs || [],
          planner_diagnostics: routeInfo.planner_diagnostics || routingResponse.planner_diagnostics || {},
          objective_used:
            routeInfo.planner_diagnostics?.objective_used ||
            routingResponse.planner_diagnostics?.objective_used ||
            objectiveUsed,
          is_fallback: routingResponse.is_fallback || false,
          fallback_reason: routingResponse.fallback_reason || null,
          optimization_job_id: optimizationJob.id,
          optimization_job_status: 'completed',
        },
        status: RouteStatus.PLANNED,
        totalDistanceKm: routeInfo.total_distance_km,
        totalDurationMinutes: routeInfo.total_duration_minutes,
        jobCount: routeInfo.num_jobs,
        polyline,
        color,
        eta: null,
      });
      this.syncPersistedWorkflowStatus(routeEntity as Route);

      preparedRoutes.push(routeEntity as Route);
    }

    let savedRoutes: Route[];
    try {
      savedRoutes = await this.persistOptimizedRoutes(preparedRoutes, organizationId, actor);
    } catch (error) {
      this.optimizationJobs.update(optimizationJob.id, 'failed', {
        error: 'JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE',
      });
      throw error;
    }

    for (const savedRoute of savedRoutes) {
      this.dispatchGateway.emitRouteCreated(savedRoute);
      await this.logDispatchEvent({
        routeId: savedRoute.id,
        source: 'workflow',
        code: 'ROUTE_CREATED',
        message: 'Route created from global optimization result.',
        eventType: 'ROUTE_CREATED',
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: {
          vehicleId: savedRoute.vehicleId,
          jobCount: savedRoute.jobIds.length,
          status: savedRoute.status,
        },
      });
    }

    const duration = Date.now() - startTime;
    this.logger.log(`[ROUTE:CREATE_GLOBAL] Created ${savedRoutes.length} routes in ${duration}ms`);

    this.optimizationJobs.update(optimizationJob.id, 'completed', {
      fallbackUsed: Boolean(routingResponse.is_fallback),
      warnings: routingResponse.warnings || [],
      resultRouteIds: savedRoutes.map((route) => route.id),
      metrics: {
        routeCount: savedRoutes.length,
        droppedJobCount: routingResponse.unassigned_jobs?.length || 0,
        optimizationStatus: routingResponse.optimization_status || 'optimized',
        dataQuality: routingResponse.data_quality || 'live',
        objective: objectiveUsed,
        objectiveLabel: getOptimizationObjectiveLabel(objectiveUsed),
      },
    });

    return {
      routes: savedRoutes,
      optimizationStatus: routingResponse.optimization_status || 'optimized',
      dataQuality: routingResponse.data_quality || 'live',
      droppedJobIds: routingResponse.unassigned_jobs || [],
      warnings: routingResponse.warnings || [],
      optimizerHealth: this.getOptimizerHealth(),
    };
  }

  /**
   * Create a new route with optimization
   */
  async create(
    createRouteDto: CreateRouteDto,
    actor?: DispatchActorContext,
  ): Promise<Route> {
    const objectiveUsed = this.resolveOptimizationObjective(createRouteDto.objective);
    const startTime = Date.now();
    this.logger.log(
      `[ROUTE:CREATE] Starting route creation for vehicle ${createRouteDto.vehicleId.substring(0, 8)} with ${createRouteDto.jobIds.length} jobs`,
    );

    // Step 1: Validate vehicle exists
    this.logger.log(`[ROUTE:CREATE:STEP1] Validating vehicle ${createRouteDto.vehicleId.substring(0, 8)}...`);
    const vehicle = await this.vehicleRepository.findOne({
      where: actor?.organizationId
        ? { id: createRouteDto.vehicleId, organizationId: actor.organizationId }
        : { id: createRouteDto.vehicleId },
    });

    if (!vehicle) {
      throw new NotFoundException(
        `VEHICLE_NOT_FOUND: Vehicle with ID ${createRouteDto.vehicleId} does not exist`,
      );
    }
    this.logger.log(`[ROUTE:CREATE:STEP1] Vehicle found: ${vehicle.licensePlate || vehicle.id.substring(0, 8)} (status: ${vehicle.status})`);

    // Step 2: Validate jobs exist and are pending
    this.logger.log(`[ROUTE:CREATE:STEP2] Validating ${createRouteDto.jobIds.length} jobs...`);
    const jobs = actor?.organizationId
      ? await this.loadJobsByIds(createRouteDto.jobIds, actor.organizationId)
      : await this.jobRepository.findByIds(createRouteDto.jobIds);

    if (jobs.length !== createRouteDto.jobIds.length) {
      const foundIds = jobs.map((j) => j.id);
      const missingIds = createRouteDto.jobIds.filter((id) => !foundIds.includes(id));
      throw new BadRequestException(
        `JOBS_NOT_FOUND: ${missingIds.length} job(s) not found: [${missingIds.map(id => id.substring(0, 8)).join(', ')}]`,
      );
    }

    const nonPendingJobs = jobs.filter(
      (job) => ![JobStatus.PENDING, JobStatus.UNSCHEDULED].includes(job.status),
    );
    if (nonPendingJobs.length > 0) {
      throw new BadRequestException(
        `JOBS_INVALID_STATUS: ${nonPendingJobs.length} job(s) not in 'pending' status: [${nonPendingJobs.map((j) => `${j.id.substring(0, 8)}:${j.status}`).join(', ')}]`,
      );
    }
    this.logger.log(`[ROUTE:CREATE:STEP2] All ${jobs.length} jobs validated successfully`);
    const organizationId =
      actor?.organizationId ||
      vehicle.organizationId ||
      jobs[0]?.organizationId ||
      null;
    await this.ensureOrganizationScope(organizationId, [vehicle], jobs);
    if (createRouteDto.driverId) {
      const driver = organizationId
        ? await this.driverRepository.findOne({
            where: { id: createRouteDto.driverId, organizationId },
          })
        : null;
      if (!driver || driver.employmentStatus !== 'active') {
        throw new BadRequestException('DRIVER_OUTSIDE_ORGANIZATION_OR_INACTIVE');
      }
    }
    const optimizationJob = this.optimizationJobs.create({
      kind: 'single-route',
      objective: objectiveUsed,
      organizationId: organizationId || undefined,
      vehicleIds: [createRouteDto.vehicleId],
      jobIds: createRouteDto.jobIds,
      metrics: {
        objective: objectiveUsed,
        objectiveLabel: getOptimizationObjectiveLabel(objectiveUsed),
      },
    });
    this.optimizationJobs.update(optimizationJob.id, 'running');

    // Step 3: Call routing service for optimization
    this.logger.log(`[ROUTE:CREATE:STEP3] Calling routing service for route optimization...`);
    let routingResponse: RoutingServiceResponse;
    try {
      routingResponse = await this.callRoutingService(
        createRouteDto.vehicleId,
        createRouteDto.jobIds,
        objectiveUsed,
        organizationId || undefined,
      );
    } catch (error: any) {
      this.optimizationJobs.update(optimizationJob.id, 'failed', {
        error: error?.message || 'optimization failed',
      });
      throw error;
    }

    try {
      this.rejectUnverifiedOptimizerOutput({
        data_quality: routingResponse.data_quality,
        optimization_status: routingResponse.optimization_status,
        is_fallback: routingResponse.is_fallback === true,
        planner_diagnostics: routingResponse.planner_diagnostics,
      });
    } catch (error) {
      this.optimizationJobs.update(optimizationJob.id, 'failed', {
        error: 'ROUTE_QUALITY_NOT_DISPATCHABLE',
      });
      throw error;
    }

    // Step 4: Extract optimized job order
    this.logger.log(`[ROUTE:CREATE:STEP4] Extracting optimized job order...`);
    const optimizedJobIds = routingResponse.route.map((r) => r.job_id);
    this.logger.log(`[ROUTE:CREATE:STEP4] Optimized order: [${optimizedJobIds.map(id => id.substring(0, 8)).join(' -> ')}]`);

    // Step 5: Generate polyline geometry
    this.logger.log(`[ROUTE:CREATE:STEP5] Generating polyline geometry...`);
    const polyline = await this.generatePolyline(
      optimizedJobIds,
      routingResponse,
    );

    // Assign a color for route visualization
    const color = this.getNextRouteColor();

    // Calculate ETA (planned start + duration)
    let eta: Date | null = null;
    if (createRouteDto.plannedStart && routingResponse.total_duration_minutes) {
      const startTime = new Date(createRouteDto.plannedStart);
      eta = new Date(
        startTime.getTime() + routingResponse.total_duration_minutes * 60000,
      );
    }

    // Step 6: Create and save route entity
    this.logger.log(`[ROUTE:CREATE:STEP6] Saving route entity to database...`);
    const route = this.routeRepository.create({
      organizationId: organizationId || undefined,
      vehicleId: createRouteDto.vehicleId,
      driverId: createRouteDto.driverId,
      jobIds: optimizedJobIds,
      routeData: {
        ...routingResponse,
        data_quality: routingResponse.data_quality || 'live',
        optimization_status: routingResponse.optimization_status || 'optimized',
        warnings: routingResponse.warnings || [],
        dropped_jobs: routingResponse.dropped_jobs || [],
        planner_diagnostics: routingResponse.planner_diagnostics || {},
        objective_used:
          routingResponse.planner_diagnostics?.objective_used || objectiveUsed,
        is_fallback: routingResponse.is_fallback || false,
        fallback_reason: routingResponse.fallback_reason || null,
        optimization_job_id: optimizationJob.id,
        optimization_job_status: 'completed',
      },
      status: RouteStatus.PLANNED,
      totalDistanceKm: routingResponse.total_distance_km,
      totalDurationMinutes: routingResponse.total_duration_minutes,
      jobCount: routingResponse.num_jobs,
      polyline,
      color,
      eta,
      plannedStart: createRouteDto.plannedStart
        ? new Date(createRouteDto.plannedStart)
        : null,
      notes: createRouteDto.notes,
    });
    this.syncPersistedWorkflowStatus(route as Route);

    let savedRoute: Route;
    try {
      [savedRoute] = await this.persistOptimizedRoutes([route as Route], organizationId, actor);
    } catch (error) {
      this.optimizationJobs.update(optimizationJob.id, 'failed', {
        error: 'JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE',
      });
      throw error;
    }

    const duration = Date.now() - startTime;
    this.logger.log(
      `[ROUTE:CREATE:COMPLETE] Route ${savedRoute.id.substring(0, 8)} created in ${duration}ms (color: ${color}, distance: ${routingResponse.total_distance_km}km, stops: ${routingResponse.num_jobs})`,
    );

    // Broadcast only after the route, version, and job claim commit together.
    this.logger.log(`[ROUTE:CREATE:STEP7] Broadcasting route creation via WebSocket...`);
    this.dispatchGateway.emitRouteCreated(savedRoute);
    await this.logDispatchEvent({
      routeId: savedRoute.id,
      source: 'workflow',
      code: 'ROUTE_CREATED',
      message: 'Route created from dispatch planning request.',
      eventType: 'ROUTE_CREATED',
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
      payload: {
        vehicleId: savedRoute.vehicleId,
        jobCount: savedRoute.jobIds.length,
        status: savedRoute.status,
      },
    });

    this.optimizationJobs.update(optimizationJob.id, 'completed', {
      routeId: savedRoute.id,
      fallbackUsed: Boolean(routingResponse.is_fallback),
      warnings: routingResponse.warnings || [],
      resultRouteIds: [savedRoute.id],
      metrics: {
        droppedJobCount: routingResponse.dropped_jobs?.length || 0,
        optimizationStatus: routingResponse.optimization_status || 'optimized',
        dataQuality: routingResponse.data_quality || 'live',
        totalDistanceKm: routingResponse.total_distance_km,
        totalDurationMinutes: routingResponse.total_duration_minutes,
        objective: objectiveUsed,
        objectiveLabel: getOptimizationObjectiveLabel(objectiveUsed),
      },
    });
    return savedRoute;
  }

  /**
   * Find all routes
   */
  async findAll(status?: RouteStatus, actor?: DispatchActorContext): Promise<Route[]> {
    const query = this.routeReadQuery(actor).orderBy('route.createdAt', 'DESC');
    if (status) {
      query.andWhere('route.status = :status', { status });
    }
    return (await query.getMany()).map((route) => this.omitUnavailableVehicleRelation(route));
  }

  private routeReadQuery(actor?: DispatchActorContext) {
    const organizationId = actor?.organizationId;
    const query = this.routeRepository.createQueryBuilder('route').leftJoinAndSelect(
      'route.vehicle',
      'vehicle',
      organizationId ? 'vehicle.organizationId = :organizationId' : undefined,
      { organizationId },
    );
    if (organizationId) {
      query.where('route.organizationId = :organizationId', { organizationId });
    }
    return query;
  }

  private omitUnavailableVehicleRelation(route: Route): Route {
    // A filtered/deleted relation is not an instruction to clear its stored ID
    // when a caller subsequently saves notes, status or version metadata.
    if (route.vehicleId && !route.vehicle) {
      delete route.vehicle;
    }
    return route;
  }

  private async attachVisibleVehicle(route: Route, actor?: DispatchActorContext): Promise<Route> {
    const visible = await this.findOne(route.id, actor);
    if (visible.vehicle) route.vehicle = visible.vehicle;
    else delete route.vehicle;
    return route;
  }

  /**
   * Find one route by ID
   */
  async findOne(id: string, actor?: DispatchActorContext): Promise<Route> {
    const route = await this.routeReadQuery(actor)
      .andWhere('route.id = :id', { id })
      .getOne();

    if (!route) {
      throw new NotFoundException(`Route ${id} not found`);
    }

    return this.omitUnavailableVehicleRelation(route);
  }

  async listRouteVersions(routeId: string, actor?: DispatchActorContext): Promise<RouteVersion[]> {
    return this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
      // This apparent read may backfill route/version rows; keep it behind the
      // same service-off boundary as explicit version writes.
      if (hasVerifiedRoadNetworkRouteEvidence(route.routeData)) {
        await this.ensureRouteVersionBackfill(route, actor, manager);
      }
      return manager.getRepository(RouteVersion).find({
        where: { routeId, organizationId: route.organizationId },
        order: { versionNumber: 'DESC' },
      });
    });
  }

  async createRouteVersionSnapshot(
    routeId: string,
    actor?: DispatchActorContext,
  ): Promise<RouteVersion> {
    return this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
      if (hasVerifiedRoadNetworkRouteEvidence(route.routeData)) {
        await this.ensureRouteVersionBackfill(route, actor, manager);
      }
      const versions = manager.getRepository(RouteVersion);
      const version = versions.create({
        routeId,
        organizationId: route.organizationId,
        versionNumber: await this.getNextRouteVersionNumber(routeId, route.organizationId, manager),
        status: 'DRAFT',
        snapshot: this.buildRouteVersionSnapshot(route),
        createdByUserId: this.getActorUserId(actor),
      });
      const saved = await versions.save(version);
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId,
        aggregateType: 'ROUTE_VERSION',
        aggregateId: saved.id,
        eventType: 'ROUTE_VERSION_CREATED',
        source: 'workflow',
        code: 'ROUTE_VERSION_CREATED',
        message: 'Route version snapshot created.',
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: {
          versionId: saved.id,
          versionNumber: saved.versionNumber,
          routeSnapshot: this.buildRouteSnapshot(route),
        },
      }, manager);
      return saved;
    });
  }

  async reviewRouteVersion(
    routeId: string,
    versionId: string,
    actor?: DispatchActorContext,
  ): Promise<RouteVersion> {
    return this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
      const versions = manager.getRepository(RouteVersion);
      const version = await versions.findOne({
        where: { id: versionId, routeId, organizationId: route.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!version) throw new NotFoundException(`Route version ${versionId} not found`);
      if (version.status !== 'DRAFT') {
        throw new BadRequestException(
          `Only DRAFT versions can be reviewed. Current: ${version.status}`,
        );
      }
      version.status = 'REVIEWED';
      version.reviewedByUserId = this.getActorUserId(actor);
      version.reviewedAt = new Date();
      const saved = await versions.save(version);
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId,
        aggregateType: 'ROUTE_VERSION',
        aggregateId: saved.id,
        eventType: 'ROUTE_VERSION_REVIEWED',
        source: 'workflow',
        code: 'ROUTE_VERSION_REVIEWED',
        message: 'Route version moved to review state.',
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: { versionId: saved.id, versionNumber: saved.versionNumber },
      }, manager);
      return saved;
    });
  }

  async approveRouteVersion(
    routeId: string,
    versionId: string,
    actor?: DispatchActorContext,
  ): Promise<RouteVersion> {
    return this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
      const versions = manager.getRepository(RouteVersion);
      const version = await versions.findOne({
        where: { id: versionId, routeId, organizationId: route.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!version) throw new NotFoundException(`Route version ${versionId} not found`);
      if (!['DRAFT', 'REVIEWED'].includes(version.status)) {
        throw new BadRequestException(
          `Only DRAFT or REVIEWED versions can be approved. Current: ${version.status}`,
        );
      }
      version.status = 'APPROVED';
      version.approvedByUserId = this.getActorUserId(actor);
      version.approvedAt = new Date();
      const saved = await versions.save(version);
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId,
        aggregateType: 'ROUTE_VERSION',
        aggregateId: saved.id,
        eventType: 'ROUTE_VERSION_APPROVED',
        source: 'workflow',
        code: 'ROUTE_VERSION_APPROVED',
        message: 'Route version approved for publish.',
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: { versionId: saved.id, versionNumber: saved.versionNumber },
      }, manager);
      return saved;
    });
  }

  async publishRouteVersion(
    routeId: string,
    versionId: string,
    actor?: DispatchActorContext,
  ): Promise<RouteVersion> {
    const { route, saved } = await this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
      if ([RouteStatus.IN_PROGRESS, RouteStatus.COMPLETED, RouteStatus.CANCELLED].includes(route.status)) {
        throw new BadRequestException(
          `Route ${routeId} cannot publish versions while in status ${route.status}`,
        );
      }
      // An older approved snapshot must not erase a newer reroute hold and
      // restore dispatchable optimizer evidence while the request stays open.
      const openReroute = await manager.getRepository(RerouteRequest).findOne({
        where: { routeId, organizationId: route.organizationId, status: In(['requested', 'approved']) },
      });
      if (openReroute || isDispatchBlockedByRerouteState(
        (route.routeData?.reroute_state as string | null) || null,
      )) {
        throw new BadRequestException('ROUTE_REROUTE_PENDING');
      }
      const versions = manager.getRepository(RouteVersion);
      const version = await versions.findOne({
        where: { id: versionId, routeId, organizationId: route.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!version) throw new NotFoundException(`Route version ${versionId} not found`);
      if (version.status !== 'APPROVED') {
        throw new BadRequestException(
          `Only APPROVED versions can be published. Current: ${version.status}`,
        );
      }
      const latest = await versions.findOne({
        where: { routeId, organizationId: route.organizationId },
        order: { versionNumber: 'DESC' },
      });
      if (latest?.id !== version.id) {
        throw new BadRequestException('ROUTE_VERSION_NOT_LATEST');
      }
      const snapshotRoute = (version.snapshot?.route || {}) as Record<string, unknown>;
      const snapshotRouteData = (version.snapshot?.routeData || {}) as Record<string, unknown>;
      const lastAppliedReroute = await manager.getRepository(RerouteRequest).findOne({
        where: { routeId, organizationId: route.organizationId, status: 'applied' },
        order: { appliedAt: 'DESC', createdAt: 'DESC' },
      });
      if (lastAppliedReroute &&
          snapshotRouteData.last_applied_reroute_request_id !== lastAppliedReroute.id) {
        throw new BadRequestException('ROUTE_VERSION_STALE_AFTER_REROUTE');
      }
      this.requireVerifiedRouteForOperation({ routeData: snapshotRouteData } as Route);
      // Applying an older solve must not bind it to a different truck on the locked route.
      if (!route.vehicleId || version.snapshot.vehicleId !== route.vehicleId) {
        throw new BadRequestException({
          code: 'ROUTE_VEHICLE_REQUIRES_REOPTIMIZATION',
          message: 'This version does not verify the current vehicle. Reoptimize in Routing before publishing.',
        });
      }
      const nextJobIds = Array.isArray(snapshotRoute.jobIds)
        ? (snapshotRoute.jobIds as string[])
        : route.jobIds;
      const nextDriverId = typeof version.snapshot?.driverId === 'string'
        ? String(version.snapshot.driverId)
        : route.driverId;
      // Approval does not make old/deleted/foreign references authoritative.
      await this.validateRouteUpdateReferences(route, {
        jobIds: nextJobIds,
        driverId: nextDriverId,
        vehicleId: route.vehicleId || undefined,
      }, manager);
      const currentJobs = await this.lockRouteJobsForMutation(manager, route, nextJobIds);
      // A version contains a route snapshot, not a snapshot of job-stop
      // ownership. It may reorder current work, but must not resurrect an old
      // membership after a job has moved away or create a route without stops.
      if (new Set(nextJobIds).size !== new Set(route.jobIds).size ||
          nextJobIds.some((jobId) => !route.jobIds.includes(jobId))) {
        throw new BadRequestException('ROUTE_JOB_SET_CHANGED');
      }
      if (currentJobs.some((job) => job.status && ![
        JobStatus.PENDING, JobStatus.UNSCHEDULED, JobStatus.SCHEDULED, JobStatus.ASSIGNED,
      ].includes(job.status))) {
        throw new BadRequestException('ROUTE_JOB_STATUS_CHANGED');
      }
      const activeStops = await this.requireOperationalCargo(manager, route, currentJobs, snapshotRouteData.cargoInputs);
      if (!coversPickups(currentJobs, activeStops, snapshotRouteData.solvedStopIds, snapshotRouteData.signatureInputs)) {
        throw new BadRequestException('PICKUP_SOLVE_REQUIRED: Reoptimize pickup and delivery together in Planning.');
      }
      if (currentJobs.some(job => signatureMismatch(job, snapshotRouteData.signatureInputs, activeStops))) {
        throw new BadRequestException('SIGNATURE_REVIEW_REQUIRED: Review signatures in Jobs and solve in Planning.');
      }
      if (nextJobIds.length > 0) {
        const claimed = await manager.getRepository(Job).createQueryBuilder()
          .update()
          .set({ assignedRouteId: route.id, status: JobStatus.ASSIGNED })
          .where('id IN (:...jobIds)', { jobIds: nextJobIds })
          .andWhere('organization_id = :organizationId', { organizationId: route.organizationId })
          .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :routeId)', { routeId: route.id })
          .execute();
        if (claimed.affected !== nextJobIds.length) {
          throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
        }
      }
      await versions.update(
        { routeId, organizationId: route.organizationId, status: 'PUBLISHED' },
        { status: 'SUPERSEDED' },
      );
      version.status = 'PUBLISHED';
      version.publishedByUserId = this.getActorUserId(actor);
      version.publishedAt = new Date();
      route.jobIds = nextJobIds;
      route.driverId = nextDriverId;
      if (Object.prototype.hasOwnProperty.call(version.snapshot, 'notes')) {
        if (version.snapshot.notes !== null && typeof version.snapshot.notes !== 'string') {
          throw new BadRequestException('ROUTE_NOTES_INVALID');
        }
        route.notes = version.snapshot.notes as string;
      }
      if (Object.prototype.hasOwnProperty.call(version.snapshot, 'plannedStart')) {
        const plannedStart = version.snapshot.plannedStart;
        if (plannedStart !== null && typeof plannedStart !== 'string') {
          throw new BadRequestException('ROUTE_PLANNED_START_INVALID');
        }
        const parsed = typeof plannedStart === 'string' ? new Date(plannedStart) : null;
        if (parsed && Number.isNaN(parsed.getTime())) {
          throw new BadRequestException('ROUTE_PLANNED_START_INVALID');
        }
        route.plannedStart = parsed as Date;
      }
      route.polyline = (version.snapshot?.polyline as any) || route.polyline;
      route.routeData = {
        ...((version.snapshot?.routeData as Record<string, unknown>) || route.routeData || {}),
        route_version: this.buildRouteVersionMetadata(version, {
          lastPublishedVersionId: version.id,
          lastPublishedVersionNumber: version.versionNumber,
        }),
      };
      route.totalDistanceKm = typeof snapshotRoute.totalDistanceKm === 'number'
        ? Number(snapshotRoute.totalDistanceKm) : route.totalDistanceKm;
      route.totalDurationMinutes = typeof snapshotRoute.totalDurationMinutes === 'number'
        ? Number(snapshotRoute.totalDurationMinutes) : route.totalDurationMinutes;
      route.jobCount = Array.isArray(route.jobIds) ? route.jobIds.length : route.jobCount;
      await this.checkOperationalReservation(manager, route);
      this.syncPersistedWorkflowStatus(route);
      await manager.getRepository(Route).save(route);
      await this.resequenceRouteRunStops(manager, route.id, route.organizationId, nextJobIds);
      const saved = await versions.save(version);
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId,
        aggregateType: 'ROUTE_VERSION',
        aggregateId: saved.id,
        eventType: 'ROUTE_VERSION_PUBLISHED',
        source: 'workflow',
        code: 'ROUTE_VERSION_PUBLISHED',
        message: 'Route version published as the active plan.',
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: { versionId: saved.id, versionNumber: saved.versionNumber },
      }, manager);
      return { route, saved };
    }, true);
    // The locked row omits its relation; emit the committed tenant-filtered
    // shape used by normal route reads.
    this.dispatchGateway.emitRouteUpdated(await this.attachVisibleVehicle(route, actor));
    return saved;
  }

  private async validateRouteUpdateReferences(route: Route, update: UpdateRouteDto, manager?: EntityManager) {
    const scope = route.organizationId ? { organizationId: route.organizationId } : {};
    const vehicles = manager?.getRepository(Vehicle) || this.vehicleRepository;
    const drivers = manager?.getRepository(Driver) || this.driverRepository;
    const jobs = manager?.getRepository(Job) || this.jobRepository;
    let vehicle: Vehicle | undefined;
    if (update.vehicleId) {
      const found = await vehicles.findOne({ where: { id: update.vehicleId, ...scope } });
      if (!found) throw new NotFoundException('Vehicle not found');
      vehicle = found;
    }
    if (update.driverId) {
      const driver = await drivers.findOne({ where: { id: update.driverId, ...scope } });
      if (!driver) throw new NotFoundException('Driver not found');
    }
    if (update.jobIds?.length) {
      const ids = [...new Set(update.jobIds)];
      const found = await jobs.find({ where: { id: In(ids), ...scope } });
      if (found.length !== ids.length) throw new NotFoundException('One or more jobs were not found');
    }
    return vehicle;
  }

  private async requireOperationalCargo(manager: EntityManager, route: Route, jobs: Job[], inputs: unknown, starting = false) {
    requireSolvedCargo(jobs, inputs);
    const manifest = new Set(jobs.map((job) => job.id));
    // Historical skipped stops are not current cargo. An outstanding stop that
    // is absent from the job manifest must not slip past the legacy start API.
    const activeStops = await manager.getRepository(RouteRunStop).find({
      select: { jobId: true, jobStopId: true, proofRequired: true, stopSequence: true }, where: { routeId: route.id, organizationId: route.organizationId,
        status: In(['PENDING', 'DISPATCHED', 'ARRIVED']) },
    });
    if (!coversPickups(jobs, activeStops, route.routeData?.solvedStopIds, route.routeData?.signatureInputs)) {
      throw new BadRequestException('PICKUP_SOLVE_REQUIRED: Reoptimize pickup and delivery together in Planning.');
    }
    if (jobs.some(job => signatureMismatch(job, route.routeData?.signatureInputs, activeStops))) {
      throw new BadRequestException('SIGNATURE_REVIEW_REQUIRED: Review stop signatures and replan.');
    }
    // A draft may still be assembling its stops, but the start transition
    // must see every manifest job. A removed job's historical stop cannot count.
    const activeJobs = new Set(activeStops.map(stop => stop.jobId));
    if (activeStops.some(stop => !manifest.has(stop.jobId)) || (starting && activeJobs.size !== manifest.size)) {
      throw new BadRequestException('ROUTE_STOP_JOB_SET_CHANGED: Review the active stop manifest before dispatch.');
    }
    return activeStops;
  }

  private async lockRouteJobsForMutation(
    manager: EntityManager,
    route: Route,
    jobIds: string[],
    requireUnique = true,
  ): Promise<Job[]> {
    const uniqueIds = [...new Set(jobIds)];
    if (requireUnique && uniqueIds.length !== jobIds.length) {
      throw new BadRequestException('ROUTE_QUALITY_OR_JOB_SET_INVALID');
    }
    if (uniqueIds.length === 0) return [];
    const jobs = await manager.getRepository(Job).createQueryBuilder('job')
      .where('job.id IN (:...jobIds)', { jobIds: uniqueIds })
      .andWhere('job.organizationId = :organizationId', { organizationId: route.organizationId })
      .orderBy('job.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
    if (jobs.length !== uniqueIds.length || jobs.some((job) =>
      job.assignedRouteId && job.assignedRouteId !== route.id)) {
      throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
    }
    return jobs;
  }

  /**
   * Update a route
   */
  async update(
    id: string,
    updateRouteDto: UpdateRouteDto,
    actor?: DispatchActorContext,
  ): Promise<Route> {
    const visibleRoute = await this.findOne(id, actor);
    if (updateRouteDto.status) {
      const normalizedNextStatus = this.normalizeRouteStatus(updateRouteDto.status);
      updateRouteDto.status = normalizedNextStatus as any;
      if ([RouteStatus.ASSIGNED, RouteStatus.IN_PROGRESS].includes(normalizedNextStatus as RouteStatus)) {
        this.requireVerifiedRouteForOperation(visibleRoute);
      }
    }
    if (updateRouteDto.status && updateRouteDto.status !== visibleRoute.status) {
      if (Object.keys(updateRouteDto).some((key) => key !== 'status')) {
        throw new BadRequestException('ROUTE_STATUS_AND_DRAFT_EDIT_MIXED');
      }
      // Preserve the reference validation formerly applied before delegating
      // state transitions, even though the transition ignores other fields.
      await this.validateRouteUpdateReferences(visibleRoute, updateRouteDto);
      this.ensureValidRouteTransition(visibleRoute.status, updateRouteDto.status as RouteStatus);
      if (updateRouteDto.status === RouteStatus.IN_PROGRESS) {
        return this.startRoute(id, actor);
      }
      if (updateRouteDto.status === RouteStatus.COMPLETED) {
        return this.completeRoute(id, actor);
      }
      if (updateRouteDto.status === RouteStatus.CANCELLED) {
        return this.cancelRoute(id, actor);
      }
      throw new BadRequestException('ROUTE_STATUS_REQUIRES_WORKFLOW');
    }

    const updatedRoute = await this.withActiveLockedRoute(id, actor, async (manager, route) => {
      if (route.status !== visibleRoute.status) {
        throw new BadRequestException('Route changed while editing; refresh and retry');
      }
      if ([RouteStatus.IN_PROGRESS, RouteStatus.COMPLETED, RouteStatus.CANCELLED].includes(route.status)) {
        throw new BadRequestException('ROUTE_DRAFT_EDIT_UNAVAILABLE');
      }
      // Keep linked resources in their dedicated assignment/reoptimization
      // workflows. A generic DTO has no new road-network evidence or stop
      // ownership transaction with which to publish these changes safely.
      await this.validateRouteUpdateReferences(route, updateRouteDto, manager);
      if (updateRouteDto.vehicleId !== undefined && updateRouteDto.vehicleId !== route.vehicleId) {
        throw new BadRequestException('ROUTE_VEHICLE_REQUIRES_REOPTIMIZATION');
      }
      if (updateRouteDto.driverId !== undefined && updateRouteDto.driverId !== route.driverId) {
        throw new BadRequestException('ROUTE_DRIVER_REQUIRES_ASSIGNMENT');
      }
      if (updateRouteDto.jobIds !== undefined && (
        updateRouteDto.jobIds.length !== route.jobIds.length ||
        updateRouteDto.jobIds.some((jobId, index) => jobId !== route.jobIds[index])
      )) {
        throw new BadRequestException('ROUTE_JOBS_REQUIRE_REOPTIMIZATION');
      }
      if (updateRouteDto.objective !== undefined) {
        throw new BadRequestException('ROUTE_OBJECTIVE_REQUIRES_REOPTIMIZATION');
      }
      if (updateRouteDto.notes === undefined && updateRouteDto.plannedStart === undefined) {
        return route;
      }
      const draft = await this.routeVersioning.getOrCreateEditableDraftVersion(route, actor, manager);
      const beforeSnapshot = draft.snapshot;
      const snapshot = { ...draft.snapshot };
      if (updateRouteDto.notes !== undefined) snapshot.notes = updateRouteDto.notes;
      if (updateRouteDto.plannedStart !== undefined) {
        const plannedStart = updateRouteDto.plannedStart === null
          ? null : new Date(updateRouteDto.plannedStart);
        if (plannedStart && Number.isNaN(plannedStart.getTime())) {
          throw new BadRequestException('ROUTE_PLANNED_START_INVALID');
        }
        snapshot.plannedStart = plannedStart?.toISOString() || null;
      }
      draft.snapshot = snapshot;
      await manager.getRepository(RouteVersion).save(draft);
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId: route.id,
        aggregateType: 'ROUTE_VERSION',
        aggregateId: draft.id,
        source: 'workflow',
        code: 'ROUTE_DRAFT_UPDATED',
        message: 'Route draft updated; the published route is unchanged.',
        eventType: 'ROUTE_DRAFT_UPDATED',
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: {
          versionId: draft.id,
          before: beforeSnapshot,
          after: snapshot,
        },
      }, manager);
      return route;
    });
    return this.attachVisibleVehicle(updatedRoute, actor);
  }

  /**
   * Assign a driver to a route and update related statuses
   */
  async assignDriver(
    routeId: string,
    driverId: string,
    actor?: DispatchActorContext,
  ): Promise<Route> {
    const visibleRoute = await this.findOne(routeId, actor);
    this.requireVerifiedRouteForOperation(visibleRoute);
    if (!visibleRoute.organizationId) throw new ForbiddenException('Customer service is unavailable');
    const organizationId = visibleRoute.organizationId;
    const updatedRoute = await this.routeRepository.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new ForbiddenException('Customer service is unavailable');
      return this.assignDriverWithHeldOrganizationLock(manager, organizationId, routeId, driverId, actor);
    });
    this.notifyDriverAssignmentCommitted(updatedRoute);
    return updatedRoute;
  }

  /**
   * Shared dispatch mutation for customer assignment and a narrowly scoped
   * support assignment. The caller must already hold the organization row lock
   * until its transaction commits; support adds its audit in that transaction.
   */
  async assignDriverWithHeldOrganizationLock(
    manager: EntityManager, organizationId: string, routeId: string, driverId: string,
    actor?: DispatchActorContext,
    supportGuard?: { expectedUpdatedAt: string; requireInitialAssignment: true },
  ): Promise<Route> {
    await assertOrganizationServiceActive(manager, organizationId);
    const routeRepository = manager.getRepository(Route);
    const route = await routeRepository.findOne({
      where: { id: routeId, organizationId }, lock: { mode: 'pessimistic_write' },
    });
    if (!route) throw new NotFoundException('Route not found');
    this.requireVerifiedRouteForOperation(route);
    if ([RouteStatus.COMPLETED, RouteStatus.CANCELLED].includes(route.status)) {
      throw new BadRequestException(`Cannot assign driver to ${route.status} route`);
    }
    if (supportGuard) {
      if (!route.updatedAt || route.updatedAt.toISOString() !== supportGuard.expectedUpdatedAt) {
        throw new ConflictException('Route changed; refresh before assigning a driver');
      }
      if (![RouteStatus.PLANNED, RouteStatus.ASSIGNED].includes(route.status) ||
        ![RouteWorkflowStatus.PLANNED, RouteWorkflowStatus.READY_FOR_DISPATCH].includes(route.workflowStatus) ||
        route.dispatchedAt || route.actualStart || route.driverId || !route.vehicleId ||
        isDispatchBlockedByRerouteState((route.routeData?.reroute_state as string | null) || null)) {
        throw new ConflictException('Only an unassigned, undispatched route with a vehicle can receive a support driver assignment');
      }
    }
    const driver = await manager.getRepository(Driver).findOne({
      where: { id: driverId, organizationId },
      ...(supportGuard ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!driver) throw new NotFoundException(`Driver ${driverId} not found`);
    const vehicle = route.vehicleId
      ? await manager.getRepository(Vehicle).findOne({ where: { id: route.vehicleId, organizationId },
        ...(supportGuard ? { lock: { mode: 'pessimistic_write' as const } } : {}) })
      : null;
    if (route.vehicleId && !vehicle) throw new NotFoundException('Vehicle not found');
    if (supportGuard && (driver.employmentStatus !== 'active' ||
      !['available', 'off_duty'].includes(driver.status) ||
      (driver.currentVehicleId && driver.currentVehicleId !== route.vehicleId) ||
      vehicle?.status !== 'available')) {
      throw new ConflictException('Driver or vehicle is no longer available for this route');
    }

    const lockedJobs = await this.lockRouteJobsForMutation(manager, route, route.jobIds);
    if (supportGuard && lockedJobs.some((job) =>
      ![JobStatus.PENDING, JobStatus.UNSCHEDULED, JobStatus.ASSIGNED].includes(job.status))) {
      throw new ConflictException('Route contains a job that is no longer assignable');
    }
    await this.requireOperationalCargo(manager, route, lockedJobs, route.routeData?.cargoInputs);
    await this.ensurePlanningDraftVersion(route, actor, 'assign_driver', manager);
    route.driverId = driverId;
    if (route.status === RouteStatus.PLANNED) route.status = RouteStatus.ASSIGNED;
    this.syncPersistedWorkflowStatus(route);
    await this.checkOperationalReservation(manager, route);
    await manager.getRepository(Driver).update({ id: driverId, organizationId }, {
      status: 'on_route', currentVehicleId: route.vehicleId,
    });
    if (route.vehicleId) {
      await manager.getRepository(Vehicle).update({ id: route.vehicleId, organizationId },
        { status: 'in_route' });
    }
    if (route.jobIds?.length) {
      const claim = await manager.getRepository(Job).createQueryBuilder()
        .update()
        .set({ status: JobStatus.ASSIGNED, assignedRouteId: route.id })
        .where('id IN (:...ids)', { ids: route.jobIds })
        .andWhere('organization_id = :organizationId', { organizationId })
        .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :routeId)', { routeId: route.id })
        .execute();
      if (claim.affected !== route.jobIds.length) {
        throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
      }
    }
    const updatedRoute = await routeRepository.save(route);
    await this.logDispatchEvent({
      organizationId, routeId: updatedRoute.id,
      source: 'workflow',
      code: 'ROUTE_DRIVER_ASSIGNED',
      message: 'Driver assigned to route.',
      eventType: 'ROUTE_DRIVER_ASSIGNED',
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
      payload: {
        driverId,
        vehicleId: updatedRoute.vehicleId,
        status: updatedRoute.status,
      },
    }, manager);
    if (vehicle) updatedRoute.vehicle = vehicle;
    return updatedRoute;
  }

  notifyDriverAssignmentCommitted(route: Route): void {
    try { this.dispatchGateway.emitRouteUpdated(route); }
    catch (error) { this.logger.warn(`Route ${route.id} was assigned, but its live update failed: ${String(error)}`); }
  }

  /**
   * Start a route (assign to vehicle/driver)
   */
  async startRoute(id: string, actor?: DispatchActorContext): Promise<Route> {
    this.logger.log(`[ROUTE:START] Initiating route start for ${id.substring(0, 8)}...`);

    const visibleRoute = await this.findOne(id, actor);
    this.requireVerifiedRouteForOperation(visibleRoute);
    if (!visibleRoute.organizationId) throw new ForbiddenException('Customer service is unavailable');
    const organizationId = visibleRoute.organizationId;
    const updatedRoute = await this.routeRepository.manager.transaction(async (manager) => {
      // The service-off transition takes this organization lock first. Keep it
      // through all route/vehicle/job writes so suspension cannot interleave.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new ForbiddenException('Customer service is unavailable');
      await assertOrganizationServiceActive(manager, organizationId);
      const route = await manager.getRepository(Route).findOne({
        where: { id, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!route) throw new NotFoundException('Route not found');
      this.requireVerifiedRouteForOperation(route);
      if (isDispatchBlockedByRerouteState((route.routeData?.reroute_state as string | null) || null)) {
        throw new BadRequestException(
          `Route ${id} has pending reroute state '${route.routeData?.reroute_state}' and cannot be dispatched`,
        );
      }
      if (![RouteStatus.PLANNED, RouteStatus.ASSIGNED].includes(route.status)) {
        throw new BadRequestException(
          `ROUTE_INVALID_STATUS: Cannot start route ${id.substring(0, 8)} - must be in 'planned' or 'assigned' status but is '${route.status}'`,
        );
      }
      if (!route.driverId || !route.vehicleId || !Array.isArray(route.jobIds) || route.jobIds.length === 0) {
        throw new BadRequestException('ROUTE_START_NOT_READY: Assign a driver, vehicle, and at least one job before starting');
      }
      const driver = await manager.getRepository(Driver).findOne({
        where: { id: route.driverId, organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      const vehicle = await manager.getRepository(Vehicle).findOne({
        where: { id: route.vehicleId, organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!driver || driver.employmentStatus !== 'active' || !vehicle) {
        throw new BadRequestException('ROUTE_START_NOT_READY: Assign an active driver and owned vehicle before starting');
      }
      const lockedJobs = await this.lockRouteJobsForMutation(manager, route, route.jobIds);
      await this.requireOperationalCargo(manager, route, lockedJobs, route.routeData?.cargoInputs, true);
      route.status = RouteStatus.IN_PROGRESS;
      route.actualStart = routeEventTime();
      this.syncPersistedWorkflowStatus(route);
      await assertRouteResourcesAvailable(manager, route, 'start');
      await manager.getRepository(Vehicle).update({ id: route.vehicleId, organizationId }, { status: 'in_route' });
      if (route.jobIds.length) {
        const claim = await manager.getRepository(Job).createQueryBuilder().update()
          .set({ status: JobStatus.IN_PROGRESS, assignedRouteId: route.id })
          .where('id IN (:...ids)', { ids: route.jobIds })
          .andWhere('organization_id = :organizationId', { organizationId })
          .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :routeId)', { routeId: route.id })
          .execute();
        if (claim.affected !== route.jobIds.length) {
          throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
        }
      }
      return manager.getRepository(Route).save(route);
    });

    this.logger.log(
      `[ROUTE:START:COMPLETE] Route ${updatedRoute.id.substring(0, 8)} started successfully. Vehicle ${updatedRoute.vehicleId.substring(0, 8)} now in_route with ${updatedRoute.jobIds.length} assigned jobs`,
    );
    await this.logDispatchEvent({
      routeId: updatedRoute.id,
      source: 'workflow',
      level: 'info',
      code: 'ROUTE_STARTED',
      eventType: 'ROUTE_STARTED',
      message: `Route ${updatedRoute.id} started`,
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
      payload: { status: updatedRoute.status, workflowStatus: updatedRoute.workflowStatus },
    });

    // Step 5: Broadcast via WebSocket
    this.logger.log(`[ROUTE:START:STEP5] Broadcasting route started event...`);
    this.dispatchGateway.emitRouteStarted(updatedRoute);

    return updatedRoute;
  }

  private async checkOperationalReservation(manager: EntityManager, route: Route) {
    if (route.status === RouteStatus.ASSIGNED || route.status === RouteStatus.IN_PROGRESS) {
      await assertRouteResourcesAvailable(manager, route);
    }
  }

  /** Acquire the exclusive fleet lock before resource-affecting writes, in the
   * same order as roster creation and plan publication. Other workflows retain
   * their existing shared suspension barrier. */
  private async withActiveLockedRoute<T>(
    id: string,
    actor: DispatchActorContext | undefined,
    work: (manager: EntityManager, route: Route & { organizationId: string }) => Promise<T>,
    reserveResources = false,
  ): Promise<T> {
    const visibleRoute = await this.findOne(id, actor);
    if (!visibleRoute.organizationId) {
      throw new ForbiddenException('Customer service is unavailable');
    }
    const organizationId = visibleRoute.organizationId;
    return this.routeRepository.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: reserveResources ? 'pessimistic_write' : 'pessimistic_read' },
      });
      if (!organization) throw new ForbiddenException('Customer service is unavailable');
      await assertOrganizationServiceActive(manager, organizationId);
      const route = await manager.getRepository(Route).findOne({
        where: { id, organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!route) throw new NotFoundException('Route not found');
      return work(manager, route as Route & { organizationId: string });
    });
  }

  private async withActiveLockedRoutePair<T>(
    sourceRoute: Route,
    targetRoute: Route,
    work: (manager: EntityManager, source: Route, target: Route) => Promise<T>,
  ): Promise<T> {
    const organizationId = sourceRoute.organizationId;
    if (!organizationId || targetRoute.organizationId !== organizationId) {
      throw new NotFoundException('Route not found');
    }
    return this.routeRepository.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new ForbiddenException('Customer service is unavailable');
      await assertOrganizationServiceActive(manager, organizationId);
      const locked = new Map<string, Route>();
      // A stable lock order avoids deadlocks between opposite-direction moves.
      for (const routeId of [sourceRoute.id, targetRoute.id].sort()) {
        const route = await manager.getRepository(Route).findOne({
          where: { id: routeId, organizationId }, lock: { mode: 'pessimistic_write' },
        });
        if (!route) throw new NotFoundException('Route not found');
        locked.set(routeId, route);
      }
      return work(manager, locked.get(sourceRoute.id)!, locked.get(targetRoute.id)!);
    });
  }

  /** Complete a route and related fleet/job state atomically. */
  async completeRoute(id: string, actor?: DispatchActorContext): Promise<Route> {
    const completedRoute = await this.withActiveLockedRoute(id, actor, async (manager, route) => {
      if (route.status !== RouteStatus.IN_PROGRESS) {
        throw new BadRequestException(
          `Route must be 'in_progress' to complete. Current: ${route.status}`,
        );
      }
      await reconcileRouteCompletion(manager, route);
      const saved = await manager.getRepository(Route).save(route);
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId: saved.id,
        source: 'workflow',
        level: 'info',
        code: 'ROUTE_COMPLETED',
        eventType: 'ROUTE_COMPLETED',
        message: `Route ${saved.id} completed`,
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: { status: saved.status, workflowStatus: saved.workflowStatus },
      }, manager);
      return saved;
    });

    // Preserve the tenant-filtered vehicle relation in the response while
    // broadcasting only the committed route state.
    const visibleCompletedRoute = await this.attachVisibleVehicle(completedRoute, actor);
    this.dispatchGateway.emitRouteCompleted(visibleCompletedRoute);

    return visibleCompletedRoute;
  }

  /**
   * Cancel a route
   */
  async cancelRoute(id: string, actor?: DispatchActorContext): Promise<Route> {
    const cancelledRoute = await this.withActiveLockedRoute(id, actor, async (manager, route) => {
      this.ensureValidRouteTransition(route.status, RouteStatus.CANCELLED);
      await this.lockRouteJobsForMutation(manager, route, route.jobIds);
      const wasInProgress = route.status === RouteStatus.IN_PROGRESS;
      route.status = RouteStatus.CANCELLED;
      this.syncPersistedWorkflowStatus(route);
      if (wasInProgress && route.vehicleId) {
        await manager.getRepository(Vehicle).update(
          { id: route.vehicleId, organizationId: route.organizationId },
          { status: 'available' },
        );
      }
      if (route.jobIds.length > 0) {
        const cancellation = await manager.getRepository(Job).createQueryBuilder()
          .update()
          .set({ status: JobStatus.PENDING, assignedRouteId: null })
          .where('id IN (:...ids)', { ids: route.jobIds })
          .andWhere('organization_id = :organizationId', { organizationId: route.organizationId })
          .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :routeId)', { routeId: route.id })
          .execute();
        if (cancellation.affected !== route.jobIds.length) {
          throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
        }
      }
      const saved = await manager.getRepository(Route).save(route);
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId: saved.id,
        source: 'workflow',
        level: 'warning',
        code: 'ROUTE_CANCELLED',
        eventType: 'ROUTE_CANCELLED',
        message: `Route ${saved.id} cancelled`,
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: { status: saved.status, workflowStatus: saved.workflowStatus },
      }, manager);
      return saved;
    });
    const visibleCancelledRoute = await this.attachVisibleVehicle(cancelledRoute, actor);
    this.dispatchGateway.emitRouteCancelled(visibleCancelledRoute);
    return visibleCancelledRoute;
  }

  /**
   * Get routes by vehicle
   */
  async findByVehicle(vehicleId: string, actor?: DispatchActorContext): Promise<Route[]> {
    return this.routeRepository.find({
      where: { vehicleId, ...(actor?.organizationId ? { organizationId: actor.organizationId } : {}) } as any,
      order: { createdAt: 'DESC' },
    });
  }

  private canEditDispatchRoute(route: Route) {
    return ![
      RouteStatus.IN_PROGRESS,
      RouteStatus.COMPLETED,
      RouteStatus.CANCELLED,
    ].includes(route.status);
  }

  private routeObjectiveFor(route: Route): OptimizationObjective {
    const routeData = (route.routeData || {}) as Record<string, unknown>;
    const plannerDiagnostics =
      routeData.planner_diagnostics &&
      typeof routeData.planner_diagnostics === 'object' &&
      !Array.isArray(routeData.planner_diagnostics)
        ? (routeData.planner_diagnostics as Record<string, unknown>)
        : null;
    return this.resolveOptimizationObjective(
      typeof routeData.objective_used === 'string'
        ? String(routeData.objective_used)
        : typeof plannerDiagnostics?.objective_used === 'string'
            ? String(plannerDiagnostics.objective_used)
            : undefined,
    );
  }

  private routeEditFingerprint(route: Route): string {
    return JSON.stringify({
      status: route.status,
      vehicleId: route.vehicleId,
      driverId: route.driverId,
      jobIds: route.jobIds,
      plannedStart: route.plannedStart,
      routeData: route.routeData,
      updatedAt: route.updatedAt,
    });
  }

  private optimizerJobFingerprint(job: Job): string {
    return JSON.stringify({
      revision: job.revision,
      updatedAt: job.updatedAt,
      pickupLocation: job.pickupLocation,
      deliveryLocation: job.deliveryLocation,
      timeWindowStart: job.timeWindowStart,
      timeWindowEnd: job.timeWindowEnd,
      priority: job.priority,
      weight: job.weight,
      volume: job.volume,
      quantity: job.quantity,
      estimatedDuration: job.estimatedDuration,
      routingRequirements: job.routingRequirements,
    });
  }

  private async captureOptimizerJobInputs(organizationId: string, jobIds: string[]): Promise<Map<string, string>> {
    const uniqueIds = [...new Set(jobIds)];
    if (uniqueIds.length === 0) return new Map();
    const jobs = await this.loadJobsByIds(uniqueIds, organizationId);
    if (jobs.length !== uniqueIds.length) throw new NotFoundException('One or more jobs were not found');
    // An emptied source has no optimizer call. Check both original manifests
    // here so a single-point move cannot discard the pickup leg.
    if (jobs.some(job => job.pickupAddress)) {
      throw new BadRequestException('PICKUP_SOLVE_REQUIRED: Reoptimize multi-stop jobs in Planning.');
    }
    return new Map(jobs.map((job) => [job.id, this.optimizerJobFingerprint(job)]));
  }

  private assertOptimizerJobInputsUnchanged(expected: Map<string, string>, lockedJobs: Job[]): void {
    const actual = new Map(lockedJobs.map((job) => [job.id, this.optimizerJobFingerprint(job)]));
    if (actual.size !== expected.size || [...expected].some(([id, fingerprint]) =>
      actual.get(id) !== fingerprint)) {
      throw new BadRequestException('ROUTE_OPTIMIZER_INPUT_CHANGED');
    }
  }

  private async assertRoutePreflightActive(route: Route): Promise<string> {
    if (!route.organizationId) throw new ForbiddenException('Customer service is unavailable');
    // Avoid sending suspended customer route data to the optimizer. The final
    // transaction must still recheck this state under the organization lock.
    await assertOrganizationServiceActive(this.routeRepository.manager, route.organizationId);
    return route.organizationId;
  }

  private async resequenceRouteRunStops(
    manager: EntityManager,
    routeId: string,
    organizationId: string,
    jobOrder: string[],
  ): Promise<void> {
    if (!this.routeRunStopRepository) return;
    const stops = await manager.getRepository(RouteRunStop).createQueryBuilder('stop')
      .where('stop.routeId = :routeId', { routeId })
      .andWhere('stop.organizationId = :organizationId', { organizationId })
      .orderBy('stop.stopSequence', 'ASC')
      .addOrderBy('stop.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
    if (stops.length === 0) return;
    const priority = new Map(jobOrder.map((jobId, index) => [jobId, index]));
    const ordered = [...stops].sort((left, right) =>
      (priority.get(left.jobId) ?? Number.MAX_SAFE_INTEGER) -
      (priority.get(right.jobId) ?? Number.MAX_SAFE_INTEGER) ||
      left.stopSequence - right.stopSequence || left.id.localeCompare(right.id));
    // The unique (route, sequence) index is immediate. Move every stop above
    // the current range before assigning final contiguous positions.
    const temporaryBase = Math.max(stops.length, ...stops.map((stop) => stop.stopSequence)) + stops.length + 1;
    if (temporaryBase + stops.length > 2_147_483_647) {
      throw new BadRequestException('Route stop sequence limit exceeded');
    }
    const repository = manager.getRepository(RouteRunStop);
    for (const [index, stop] of ordered.entries()) {
      const update = await repository.update(
        { id: stop.id, routeId, organizationId },
        { stopSequence: temporaryBase + index },
      );
      if (update.affected !== 1) throw new BadRequestException('Route stops changed while editing; refresh and retry');
    }
    for (const [index, stop] of ordered.entries()) {
      const update = await repository.update(
        { id: stop.id, routeId, organizationId },
        { stopSequence: index + 1 },
      );
      if (update.affected !== 1) throw new BadRequestException('Route stops changed while editing; refresh and retry');
    }
  }

  private async verifiedJobOrderResponse(route: Route, jobOrder: string[]): Promise<RoutingServiceResponse> {
    if (route.routeData?.solvedStopIds) {
      throw new BadRequestException('PICKUP_SOLVE_REQUIRED: Reoptimize multi-stop jobs in Planning.');
    }
    const response = await this.callRoutingService(
      route.vehicleId,
      jobOrder,
      this.routeObjectiveFor(route),
      route.organizationId,
    );
    this.rejectUnverifiedOptimizerOutput({
      data_quality: response.data_quality,
      optimization_status: response.optimization_status,
      is_fallback: response.is_fallback === true,
      planner_diagnostics: response.planner_diagnostics,
    });
    return response;
  }

  private async applyJobOrderToRoute(
    route: Route,
    jobOrder: string[],
    beforePersist?: () => Promise<unknown>,
    preverifiedResponse?: RoutingServiceResponse,
    precomputedPolyline?: any,
    manager?: EntityManager,
  ): Promise<Route> {
    const routes = manager?.getRepository(Route) || this.routeRepository;
    const routeObjective = this.routeObjectiveFor(route);
    if (jobOrder.length === 0) {
      if (beforePersist) await beforePersist();
      route.jobIds = [];
      route.jobCount = 0;
      route.polyline = null;
      route.totalDistanceKm = 0;
      route.totalDurationMinutes = 0;
      route.eta = null;
      route.routeData = {
        ...(typeof route.routeData === 'object' && route.routeData ? route.routeData : {}),
        route: [],
        polyline: { coordinates: [] },
        warnings: ['Route contains no assigned jobs'],
        dropped_jobs: [],
      };
      delete route.routeData.solvedDurationSeconds;
      this.syncPersistedWorkflowStatus(route);
      return routes.save(route);
    }

    const routingResponse = preverifiedResponse || await this.verifiedJobOrderResponse(route, jobOrder);
    this.rejectUnverifiedOptimizerOutput({
      data_quality: routingResponse.data_quality,
      optimization_status: routingResponse.optimization_status,
      is_fallback: routingResponse.is_fallback === true,
      planner_diagnostics: routingResponse.planner_diagnostics,
    });
    const polyline = precomputedPolyline ??
      await this.generatePolyline(jobOrder, routingResponse, route.organizationId);
    // A failed optimizer result must not create a published/draft version.
    if (beforePersist) await beforePersist();

    let eta: Date | null = null;
    if (route.plannedStart && routingResponse.total_duration_minutes) {
      const startTime = new Date(route.plannedStart);
      eta = new Date(
        startTime.getTime() + routingResponse.total_duration_minutes * 60000,
      );
    }

    route.jobIds = jobOrder;
    route.jobCount = jobOrder.length;
    route.polyline = polyline;
    route.totalDistanceKm = routingResponse.total_distance_km;
    route.totalDurationMinutes = routingResponse.total_duration_minutes;
    route.eta = eta;
    route.routeData = {
      ...(typeof route.routeData === 'object' && route.routeData ? route.routeData : {}),
      ...routingResponse,
      data_quality: routingResponse.data_quality || 'live',
      optimization_status: routingResponse.optimization_status || 'optimized',
      warnings: routingResponse.warnings || [],
      dropped_jobs: routingResponse.dropped_jobs || [],
      objective_used:
        routingResponse.planner_diagnostics?.objective_used || routeObjective,
      is_fallback: routingResponse.is_fallback || false,
      fallback_reason: routingResponse.fallback_reason || null,
    };
    // This solve supersedes any exact seconds inherited from a planner route.
    // Never compare new stops against an old return time just because their
    // rounded minutes happen to match.
    delete route.routeData.solvedDurationSeconds;
    this.syncPersistedWorkflowStatus(route);
    return routes.save(route);
  }

  /**
   * Reorder stops in a route and recalculate polyline
   */
  async reorderStops(
    routeId: string,
    newJobOrder: string[],
    actor?: DispatchActorContext,
  ): Promise<Route> {
    this.logger.log(
      `Reordering stops for route ${routeId} with ${newJobOrder.length} jobs`,
    );

    const route = await this.findOne(routeId, actor);
    const organizationId = await this.assertRoutePreflightActive(route);
    const preflightFingerprint = this.routeEditFingerprint(route);

    if (!this.canEditDispatchRoute(route)) {
      throw new BadRequestException(
        `Cannot reorder stops for ${route.status} route`,
      );
    }

    // Validate that all job IDs belong to this route
    const invalidJobs = newJobOrder.filter((jobId) => !route.jobIds.includes(jobId));
    if (invalidJobs.length > 0) {
      throw new BadRequestException(
        `Invalid job IDs: ${invalidJobs.join(', ')}`,
      );
    }

    if (newJobOrder.length !== route.jobIds.length) {
      throw new BadRequestException(
        'Job count mismatch. All jobs must be included in new order.',
      );
    }

    await this.validateRouteUpdateReferences(route, {
      jobIds: newJobOrder, vehicleId: route.vehicleId, driverId: route.driverId,
    });
    const optimizerJobInputs = await this.captureOptimizerJobInputs(organizationId, newJobOrder);
    // Optimization can take up to a minute; never hold the suspension lock
    // through that external request. Revalidate its input under the final lock.
    const response = newJobOrder.length
      ? await this.verifiedJobOrderResponse(route, newJobOrder)
      : undefined;
    const polyline = response
      ? await this.generatePolyline(newJobOrder, response, organizationId)
      : undefined;
    const updatedRoute = await this.withActiveLockedRoute(routeId, actor, async (manager, lockedRoute) => {
      if (this.routeEditFingerprint(lockedRoute) !== preflightFingerprint) {
        throw new BadRequestException('Route changed while editing; refresh and retry');
      }
      if (!this.canEditDispatchRoute(lockedRoute)) {
        throw new BadRequestException(`Cannot reorder stops for ${lockedRoute.status} route`);
      }
      await this.validateRouteUpdateReferences(lockedRoute, {
        jobIds: newJobOrder, vehicleId: lockedRoute.vehicleId, driverId: lockedRoute.driverId,
      }, manager);
      const lockedJobs = await this.lockRouteJobsForMutation(manager, lockedRoute, newJobOrder);
      this.assertOptimizerJobInputsUnchanged(optimizerJobInputs, lockedJobs);
      requireSolvedCargo(lockedJobs, response?.cargoInputs);
      const beforeSnapshot = this.buildRouteSnapshot(lockedRoute);
      const saved = await this.applyJobOrderToRoute(
        lockedRoute,
        newJobOrder,
        () => this.ensurePlanningDraftVersion(lockedRoute, actor, 'reorder_stops', manager),
        response,
        polyline,
        manager,
      );
      await this.checkOperationalReservation(manager, saved);
      await this.resequenceRouteRunStops(manager, routeId, organizationId, newJobOrder);
      await this.logDispatchEvent({
        organizationId,
        routeId: saved.id,
        source: 'workflow',
        code: 'ROUTE_REORDERED',
        message: 'Route stop order updated.',
        eventType: 'ROUTE_REORDERED',
        actor: this.getActorLabel(actor),
        actorUserId: this.getActorUserId(actor),
        payload: {
          before: beforeSnapshot,
          after: this.buildRouteSnapshot(saved),
        },
      }, manager);
      return saved;
    }, true);

    this.logger.log(
      `Route ${routeId} stops reordered. New distance: ${updatedRoute.totalDistanceKm} km`,
    );

    // Broadcast route update via WebSocket
    const visibleUpdatedRoute = await this.attachVisibleVehicle(updatedRoute, actor);
    this.dispatchGateway.emitRouteUpdated(visibleUpdatedRoute);
    return visibleUpdatedRoute;
  }

  async moveStopToRoute(
    routeId: string,
    payload: {
      jobId: string;
      targetRouteId: string;
      targetSequence?: number;
    },
    actor?: DispatchActorContext,
  ) {
    const sourceRoute = await this.findOne(routeId, actor);
    const targetRoute = await this.findOne(payload.targetRouteId, actor);
    const organizationId = await this.assertRoutePreflightActive(sourceRoute);
    if (targetRoute.organizationId !== organizationId) throw new NotFoundException('Route not found');
    const sourceFingerprint = this.routeEditFingerprint(sourceRoute);
    const targetFingerprint = this.routeEditFingerprint(targetRoute);

    if (!this.canEditDispatchRoute(sourceRoute) || !this.canEditDispatchRoute(targetRoute)) {
      throw new BadRequestException('Only not-started routes can accept dispatch edits');
    }
    if (!sourceRoute.jobIds.includes(payload.jobId)) {
      throw new BadRequestException('Job is not assigned to the selected source route');
    }
    if (sourceRoute.id === targetRoute.id) {
      const newJobOrder = sourceRoute.jobIds.filter((jobId) => jobId !== payload.jobId);
      newJobOrder.splice(
        Math.max(0, Math.min((payload.targetSequence || 1) - 1, newJobOrder.length)),
        0,
        payload.jobId,
      );
      return {
        sourceRoute: await this.reorderStops(routeId, newJobOrder, actor),
        targetRoute: await this.findOne(routeId, actor),
      };
    }
    if (!this.routeRunStopRepository) {
      throw new BadRequestException('Route run stop repository unavailable');
    }

    const movedStops = await this.routeRunStopRepository.find({
      where: { routeId: sourceRoute.id, jobId: payload.jobId, organizationId },
      order: { stopSequence: 'ASC', id: 'ASC' },
    });
    if (movedStops.length === 0) {
      throw new NotFoundException(`Route stop not found for job ${payload.jobId}`);
    }
    if (movedStops.some((stop) => !['PENDING', 'DISPATCHED'].includes(stop.status))) {
      throw new BadRequestException('Only future stops can be moved between routes');
    }

    const targetSequence = Math.max(
      1,
      Math.min(payload.targetSequence || targetRoute.jobIds.length + 1, targetRoute.jobIds.length + 1),
    );
    const nextSourceOrder = sourceRoute.jobIds.filter((jobId) => jobId !== payload.jobId);
    const nextTargetOrder = targetRoute.jobIds.filter((jobId) => jobId !== payload.jobId);
    nextTargetOrder.splice(targetSequence - 1, 0, payload.jobId);

    // Validate both original routes before either route/version is changed.
    // Checking only the destination after saving the source permits partial
    // edits and can expose foreign job coordinates through recalculation.
    await this.validateRouteUpdateReferences(sourceRoute, {
      jobIds: sourceRoute.jobIds, vehicleId: sourceRoute.vehicleId, driverId: sourceRoute.driverId,
    });
    await this.validateRouteUpdateReferences(targetRoute, {
      jobIds: nextTargetOrder, vehicleId: targetRoute.vehicleId, driverId: targetRoute.driverId,
    });
    const optimizerJobInputs = await this.captureOptimizerJobInputs(organizationId,
      [...sourceRoute.jobIds, ...nextTargetOrder]);
    // Resolve every non-empty route before any version or route write. A
    // degraded second route must not leave the first route partially moved.
    const sourceResponse = nextSourceOrder.length
      ? await this.verifiedJobOrderResponse(sourceRoute, nextSourceOrder)
      : undefined;
    const targetResponse = nextTargetOrder.length
      ? await this.verifiedJobOrderResponse(targetRoute, nextTargetOrder)
      : undefined;
    const sourcePolyline = sourceResponse
      ? await this.generatePolyline(nextSourceOrder, sourceResponse, organizationId)
      : undefined;
    const targetPolyline = targetResponse
      ? await this.generatePolyline(nextTargetOrder, targetResponse, organizationId)
      : undefined;
    const changed = await this.withActiveLockedRoutePair(sourceRoute, targetRoute,
      async (manager, lockedSource, lockedTarget) => {
        if (this.routeEditFingerprint(lockedSource) !== sourceFingerprint ||
            this.routeEditFingerprint(lockedTarget) !== targetFingerprint) {
          throw new BadRequestException('Route changed while editing; refresh and retry');
        }
        if (!this.canEditDispatchRoute(lockedSource) || !this.canEditDispatchRoute(lockedTarget) ||
            !lockedSource.jobIds.includes(payload.jobId)) {
          throw new BadRequestException('Routes changed while editing; refresh and retry');
        }
        await this.validateRouteUpdateReferences(lockedSource, {
          jobIds: lockedSource.jobIds, vehicleId: lockedSource.vehicleId, driverId: lockedSource.driverId,
        }, manager);
        await this.validateRouteUpdateReferences(lockedTarget, {
          jobIds: nextTargetOrder, vehicleId: lockedTarget.vehicleId, driverId: lockedTarget.driverId,
        }, manager);
        const sourceJobs = await this.lockRouteJobsForMutation(manager, lockedSource, lockedSource.jobIds);
        const targetJobs = await this.lockRouteJobsForMutation(manager, lockedTarget, lockedTarget.jobIds);
        this.assertOptimizerJobInputsUnchanged(optimizerJobInputs, [...sourceJobs, ...targetJobs]);
        const job = sourceJobs.find((candidate) => candidate.id === payload.jobId);
        if (!job) {
          throw new BadRequestException('Job is no longer assigned to the selected source route');
        }
        requireSolvedCargo(sourceJobs.filter((candidate) => candidate.id !== job.id), sourceResponse?.cargoInputs);
        requireSolvedCargo([...targetJobs, job], targetResponse.cargoInputs);
        const stops = manager.getRepository(RouteRunStop);
        const lockedStops = await stops.createQueryBuilder('stop')
          .where('stop.routeId = :routeId', { routeId: lockedSource.id })
          .andWhere('stop.jobId = :jobId', { jobId: payload.jobId })
          .andWhere('stop.organizationId = :organizationId', { organizationId })
          .orderBy('stop.id', 'ASC')
          .setLock('pessimistic_write')
          .getMany();
        if (lockedStops.length !== movedStops.length ||
            lockedStops.some((stop) => !movedStops.some((earlier) =>
              earlier.id === stop.id && earlier.stopSequence === stop.stopSequence && earlier.status === stop.status)) ||
            lockedStops.some((stop) => !['PENDING', 'DISPATCHED'].includes(stop.status))) {
          throw new BadRequestException('Only future stops can be moved between routes');
        }
        const beforeSource = this.buildRouteSnapshot(lockedSource);
        const beforeTarget = this.buildRouteSnapshot(lockedTarget);
        await this.ensurePlanningDraftVersion(lockedSource, actor, 'move_stop_to_route', manager);
        await this.ensurePlanningDraftVersion(lockedTarget, actor, 'move_stop_to_route', manager);
        if (lockedSource.routeData && lockedTarget.routeData) {
          transferSignatureInput(lockedSource.routeData, lockedTarget.routeData, payload.jobId);
        }
        const updatedSourceRoute = await this.applyJobOrderToRoute(
          lockedSource, nextSourceOrder, undefined, sourceResponse, sourcePolyline, manager);
        const updatedTargetRoute = await this.applyJobOrderToRoute(
          lockedTarget, nextTargetOrder, undefined, targetResponse, targetPolyline, manager);
        // Check the final pair together; both saves still roll back on a conflict.
        await this.checkOperationalReservation(manager, updatedSourceRoute);
        await this.checkOperationalReservation(manager, updatedTargetRoute);
        const targetStops = await stops.createQueryBuilder('stop')
          .where('stop.routeId = :routeId', { routeId: lockedTarget.id })
          .andWhere('stop.organizationId = :organizationId', { organizationId })
          .setLock('pessimistic_write')
          .getMany();
        const temporarySequence = Math.max(targetStops.length,
          0, ...targetStops.map((stop) => stop.stopSequence)) + lockedStops.length + 1;
        if (temporarySequence + lockedStops.length > 2_147_483_647) {
          throw new BadRequestException('Route stop sequence limit exceeded');
        }
        for (const [index, stop] of [...lockedStops].sort((left, right) =>
          left.stopSequence - right.stopSequence || left.id.localeCompare(right.id)).entries()) {
          const moved = await stops.update({
            id: stop.id, routeId: lockedSource.id, organizationId,
          }, { routeId: lockedTarget.id, stopSequence: temporarySequence + index });
          if (moved.affected !== 1) {
            throw new BadRequestException('Route stop changed while editing; refresh and retry');
          }
        }
        await this.resequenceRouteRunStops(manager, lockedSource.id, organizationId, nextSourceOrder);
        await this.resequenceRouteRunStops(manager, lockedTarget.id, organizationId, nextTargetOrder);
        const claim = await manager.getRepository(Job).createQueryBuilder()
          .update()
          .set({ assignedRouteId: lockedTarget.id })
          .where('id = :jobId', { jobId: payload.jobId })
          .andWhere('organization_id = :organizationId', { organizationId })
          .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :sourceRouteId)', {
            sourceRouteId: lockedSource.id,
          })
          .execute();
        if (claim.affected !== 1) {
          throw new BadRequestException('Job is no longer assigned to the selected source route');
        }
        await this.logDispatchEvent({
          organizationId,
          routeId: updatedSourceRoute.id,
          source: 'workflow',
          code: 'ROUTE_STOP_MOVED_OUT',
          message: `Job ${payload.jobId} moved to route ${updatedTargetRoute.id}.`,
          eventType: 'ROUTE_STOP_MOVED_OUT',
          actor: this.getActorLabel(actor),
          actorUserId: this.getActorUserId(actor),
          payload: { before: beforeSource, after: this.buildRouteSnapshot(updatedSourceRoute),
            jobId: payload.jobId, targetRouteId: updatedTargetRoute.id },
        }, manager);
        await this.logDispatchEvent({
          organizationId,
          routeId: updatedTargetRoute.id,
          source: 'workflow',
          code: 'ROUTE_STOP_MOVED_IN',
          message: `Job ${payload.jobId} received from route ${updatedSourceRoute.id}.`,
          eventType: 'ROUTE_STOP_MOVED_IN',
          actor: this.getActorLabel(actor),
          actorUserId: this.getActorUserId(actor),
          payload: { before: beforeTarget, after: this.buildRouteSnapshot(updatedTargetRoute),
            jobId: payload.jobId, sourceRouteId: updatedSourceRoute.id },
        }, manager);
        return { updatedSourceRoute, updatedTargetRoute };
      });
    const [visibleSource, visibleTarget] = await Promise.all([
      this.attachVisibleVehicle(changed.updatedSourceRoute, actor),
      this.attachVisibleVehicle(changed.updatedTargetRoute, actor),
    ]);
    this.dispatchGateway.emitRouteUpdated(visibleSource);
    this.dispatchGateway.emitRouteUpdated(visibleTarget);
    return { sourceRoute: visibleSource, targetRoute: visibleTarget };
  }

  private async findRerouteRequest(
    routeId: string,
    requestId: string,
    organizationId: string,
    manager: EntityManager,
  ): Promise<RerouteRequest> {
    const request = await manager.getRepository(RerouteRequest).findOne({
      where: { id: requestId, routeId, organizationId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!request) {
      throw new NotFoundException(`Reroute request ${requestId} not found for route ${routeId}`);
    }
    return request;
  }

  private async ensureRerouteDraftVersion(
    route: Route,
    actor: DispatchActorContext | undefined,
    mutationType: string,
    manager: EntityManager,
  ): Promise<RouteVersion> {
    if (!route.organizationId) throw new ForbiddenException('Customer service is unavailable');
    if (hasVerifiedRoadNetworkRouteEvidence(route.routeData)) {
      return this.ensurePlanningDraftVersion(route, actor, mutationType, manager);
    }
    // Requesting an exception deliberately degrades a live in-progress route.
    // Keep its next version a draft; never seed/publish degraded evidence.
    if (!['requested', 'approved'].includes(String(route.routeData?.reroute_state || ''))) {
      throw new BadRequestException('ROUTE_QUALITY_NOT_DISPATCHABLE');
    }
    const versions = manager.getRepository(RouteVersion);
    const latest = await versions.findOne({
      where: { routeId: route.id, organizationId: route.organizationId },
      order: { versionNumber: 'DESC' },
      lock: { mode: 'pessimistic_write' },
    });
    if (latest && latest.status !== 'PUBLISHED') {
      route.routeData = { ...(route.routeData || {}),
        route_version: this.buildRouteVersionMetadata(latest) };
      return latest;
    }
    const draft = versions.create({
      routeId: route.id,
      organizationId: route.organizationId,
      versionNumber: (latest?.versionNumber || 0) + 1,
      status: 'DRAFT',
      snapshot: this.buildRouteVersionSnapshot(route),
      createdByUserId: this.getActorUserId(actor),
    });
    const saved = await versions.save(draft);
    route.routeData = { ...(route.routeData || {}),
      route_version: this.buildRouteVersionMetadata(saved, latest ? {
        lastPublishedVersionId: latest.id,
        lastPublishedVersionNumber: latest.versionNumber,
        forkedFromVersionId: latest.id,
      } : {}) };
    await this.logDispatchEvent({
      organizationId: route.organizationId,
      routeId: route.id,
      aggregateType: 'ROUTE_VERSION',
      aggregateId: saved.id,
      eventType: latest ? 'ROUTE_DRAFT_FORKED_FROM_PUBLISHED' : 'ROUTE_VERSION_CREATED',
      source: 'workflow',
      code: latest ? 'ROUTE_DRAFT_FORKED_FROM_PUBLISHED' : 'ROUTE_VERSION_CREATED',
      message: latest ? `Planning draft forked before ${mutationType}.`
        : `Planning draft created before ${mutationType}.`,
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
      payload: { routeId: route.id, mutationType, draftVersionId: saved.id,
        publishedVersionId: latest?.id || null },
    }, manager);
    return saved;
  }

  private async lockFutureRerouteStops(
    manager: EntityManager,
    route: Route & { organizationId: string },
    jobIds: string[],
  ): Promise<RouteRunStop[]> {
    if (!this.routeRunStopRepository || jobIds.length === 0) return [];
    const stops = await manager.getRepository(RouteRunStop).createQueryBuilder('stop')
      .where('stop.routeId = :routeId', { routeId: route.id })
      .andWhere('stop.organizationId = :organizationId', { organizationId: route.organizationId })
      .andWhere('stop.jobId IN (:...jobIds)', { jobIds })
      .orderBy('stop.stopSequence', 'ASC')
      .addOrderBy('stop.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
    if (stops.some((stop) => !['PENDING', 'DISPATCHED'].includes(stop.status))) {
      throw new BadRequestException('Only future stops can be moved or removed');
    }
    return stops;
  }

  private async resequenceFutureRerouteStops(
    manager: EntityManager,
    route: Route & { organizationId: string },
    jobOrder: string[],
    previousJobOrder?: string[],
  ): Promise<void> {
    if (!this.routeRunStopRepository) return;
    const stops = await manager.getRepository(RouteRunStop).createQueryBuilder('stop')
      .where('stop.routeId = :routeId', { routeId: route.id })
      .andWhere('stop.organizationId = :organizationId', { organizationId: route.organizationId })
      .orderBy('stop.stopSequence', 'ASC')
      .addOrderBy('stop.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
    if (stops.length === 0) return;
    const isFuture = (stop: RouteRunStop) => ['PENDING', 'DISPATCHED'].includes(stop.status);
    const historical = stops.filter((stop) => !isFuture(stop));
    if (previousJobOrder && historical.some((stop) =>
      previousJobOrder.indexOf(stop.jobId) !== jobOrder.indexOf(stop.jobId))) {
      throw new BadRequestException('Cannot reorder already serviced route stops');
    }
    const priority = new Map(jobOrder.map((jobId, index) => [jobId, index]));
    const future = stops.filter(isFuture);
    if (future.some((stop) => !priority.has(stop.jobId))) {
      throw new BadRequestException('Route stop job mismatch; refresh and retry');
    }
    const sortedFuture = [...future].sort((left, right) =>
      priority.get(left.jobId)! - priority.get(right.jobId)! ||
      left.stopSequence - right.stopSequence || left.id.localeCompare(right.id));
    const historicalIds = new Set(historical.map((stop) => stop.id));
    let futureIndex = 0;
    const ordered = stops.map((stop) => historicalIds.has(stop.id) ? stop : sortedFuture[futureIndex++]);
    const finalSequences = new Map<string, number>();
    let priorAnchorSequence = 0;
    let cursor = 0;
    while (cursor < ordered.length) {
      const nextHistoricalIndex = ordered.findIndex((stop, index) =>
        index >= cursor && historicalIds.has(stop.id));
      const segmentEnd = nextHistoricalIndex < 0 ? ordered.length : nextHistoricalIndex;
      const nextAnchorSequence = nextHistoricalIndex < 0
        ? Number.MAX_SAFE_INTEGER : ordered[nextHistoricalIndex].stopSequence;
      if (nextAnchorSequence - priorAnchorSequence - 1 < segmentEnd - cursor) {
        throw new BadRequestException('Cannot reorder future stops across already serviced route stops');
      }
      for (let index = cursor; index < segmentEnd; index++) {
        finalSequences.set(ordered[index].id, priorAnchorSequence + index - cursor + 1);
      }
      if (nextHistoricalIndex < 0) break;
      priorAnchorSequence = nextAnchorSequence;
      cursor = nextHistoricalIndex + 1;
    }
    if (future.length === 0) return;
    const temporaryBase = Math.max(stops.length,
      ...stops.map((stop) => stop.stopSequence), ...finalSequences.values()) + stops.length + 1;
    if (temporaryBase + future.length > 2_147_483_647) {
      throw new BadRequestException('Route stop sequence limit exceeded');
    }
    const repository = manager.getRepository(RouteRunStop);
    for (const [index, stop] of future.entries()) {
      const changed = await repository.update({ id: stop.id, routeId: route.id,
        organizationId: route.organizationId }, { stopSequence: temporaryBase + index });
      if (changed.affected !== 1) {
        throw new BadRequestException('Route stops changed while editing; refresh and retry');
      }
    }
    for (const stop of future) {
      const changed = await repository.update({ id: stop.id, routeId: route.id,
        organizationId: route.organizationId }, { stopSequence: finalSequences.get(stop.id)! });
      if (changed.affected !== 1) {
        throw new BadRequestException('Route stops changed while editing; refresh and retry');
      }
    }
  }

  private buildAfterSnapshotFromSimulation(
    beforeSnapshot: any,
    action: RerouteAction,
    payload: Record<string, any>,
  ) {
    const beforeJobIds: string[] = Array.isArray(beforeSnapshot?.jobIds)
      ? [...beforeSnapshot.jobIds]
      : [];
    let jobIds = [...beforeJobIds];

    if (action === 'reorder_stops' && Array.isArray(payload.newJobOrder)) {
      jobIds = [...payload.newJobOrder];
    } else if ((action === 'remove_stop' || action === 'reassign_stop_to_route') && payload.jobId) {
      jobIds = jobIds.filter((id) => id !== payload.jobId);
    } else if (action === 'hold_stop' && payload.jobId) {
      jobIds = [...jobIds.filter((id) => id !== payload.jobId), payload.jobId];
    } else if (action === 'split_route' && typeof payload.splitAtIndex === 'number') {
      jobIds = jobIds.slice(0, payload.splitAtIndex);
    }

    const deltaFactor = Math.max(0.15, jobIds.length / Math.max(1, beforeJobIds.length));
    const totalDistanceKm = Number(((beforeSnapshot.totalDistanceKm || 0) * deltaFactor).toFixed(2));
    const totalDurationMinutes = Number(
      ((beforeSnapshot.totalDurationMinutes || 0) * deltaFactor).toFixed(2),
    );

    return {
      ...beforeSnapshot,
      jobIds,
      totalDistanceKm,
      totalDurationMinutes,
      dataQuality: preserveDegradedOrSimulatedQuality(beforeSnapshot.dataQuality || 'live'),
      optimizationStatus: 'degraded',
    };
  }

  async previewReroute(
    routeId: string,
    action: RerouteAction,
    payload: Record<string, any> | undefined,
    actor?: DispatchActorContext,
  ) {
    return this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
    validateRerouteActionPayload(action, payload, route);
    const beforeSnapshot = this.buildRouteSnapshot(route);
    const afterSnapshot = this.buildAfterSnapshotFromSimulation(
      beforeSnapshot,
      action,
      payload || {},
    );
    const constraintDiagnostics = await this.computeRerouteConstraintDiagnostics({
      route,
      action,
      payload: payload || {},
      beforeSnapshot,
      afterSnapshot,
    });
    const impactSummary = this.computeImpactSummary(beforeSnapshot, afterSnapshot);
    const alternatives = buildRerouteAlternatives(
      action,
      constraintDiagnostics,
      impactSummary,
    );
    await this.logDispatchEvent({
      organizationId: route.organizationId,
      routeId,
      source: 'reroute',
      level: constraintDiagnostics.feasible ? 'info' : 'warning',
      code: 'REROUTE_PREVIEW_GENERATED',
      message: constraintDiagnostics.feasible
        ? `Reroute preview generated for ${action}`
        : `Reroute preview generated with constraint warnings for ${action}`,
      payload: {
        action,
        feasible: constraintDiagnostics.feasible,
        reasonCodes: constraintDiagnostics.reasonCodes,
        selectedPackId: constraintDiagnostics.selectedPackId,
        packIds: constraintDiagnostics.packDiagnostics.map((pack) => pack.packId),
        reasonCode: constraintDiagnostics.reasonCodes[0] || null,
        feasibilityScore: constraintDiagnostics.feasibilityScore,
      },
      reasonCode: constraintDiagnostics.reasonCodes[0] || null,
      action,
      packId: constraintDiagnostics.selectedPackId,
    }, manager);
    return {
      beforeSnapshot,
      afterSnapshot,
      impactSummary,
      impliedDataQuality: afterSnapshot.dataQuality,
      impliedOptimizationStatus: afterSnapshot.optimizationStatus,
      impliedWorkflowStatus: deriveWorkflowRouteStatus(
        route.status,
        afterSnapshot.dataQuality,
        true,
      ),
      dispatchBlocked: isDispatchBlockedByRerouteState((route.routeData?.reroute_state as string | null) || null),
      constraintDiagnostics,
      alternatives,
      feasibilitySummary: {
        score: constraintDiagnostics.feasibilityScore,
        feasible: constraintDiagnostics.feasible,
        rationale:
          constraintDiagnostics.feasibilityScore >= 80
            ? 'Plan is operationally strong under current deterministic constraints.'
            : constraintDiagnostics.feasibilityScore >= 50
            ? 'Plan is conditionally feasible with notable conflicts.'
            : 'Plan is high-risk or infeasible without intervention.',
      },
    };
    });
  }

  private async executeSplitRoute(
    route: Route & { organizationId: string },
    payload: Record<string, any>,
    manager: EntityManager,
  ): Promise<{ childRoute: Route; parentJobIds: string[]; childJobIds: string[] }> {
    const splitAtIndex = payload.splitAtIndex;
    const originalJobIds = [...route.jobIds];
    const { parentJobIds, childJobIds } = splitRouteJobIds(route.jobIds, splitAtIndex);
    assertSplitRouteConsistency(originalJobIds, parentJobIds, childJobIds);
    const childStops = await this.lockFutureRerouteStops(manager, route, childJobIds);
    const { route_version: _parentVersion, pending_reroute_request_id: _parentRequest,
      ...childRouteData } = route.routeData || {};
    if (route.routeData?.signatureInputs) {
      childRouteData.signatureInputs = {};
      for (const id of childJobIds) transferSignatureInput(route.routeData, childRouteData, id);
    }

    if (payload.childVehicleId) {
      const childVehicle = await manager.getRepository(Vehicle).findOne({
        where: {
          id: payload.childVehicleId,
          organizationId: route.organizationId,
        },
      });
      if (!childVehicle) {
        throw new BadRequestException(`split_route childVehicleId not found: ${payload.childVehicleId}`);
      }
    }

    if (payload.childDriverId) {
      const childDriver = await manager.getRepository(Driver).findOne({
        where: {
          id: payload.childDriverId,
          organizationId: route.organizationId,
        },
      });
      if (!childDriver) {
        throw new BadRequestException(`split_route childDriverId not found: ${payload.childDriverId}`);
      }
    }

    const routes = manager.getRepository(Route);
    const childRoute = routes.create({
      organizationId: route.organizationId,
      vehicleId: payload.childVehicleId || route.vehicleId,
      driverId:
        typeof payload.childDriverId === 'string'
          ? payload.childDriverId
          : null,
      jobIds: childJobIds,
      routeData: {
        ...childRouteData,
        parent_route_id: route.id,
        split_route_child: true,
        rerouting: false,
        reroute_state: 'applied',
        pending_reroute_request_id: null,
        warnings: [
          ...(Array.isArray(route.routeData?.warnings) ? route.routeData.warnings : []),
          `Child route created from split of route ${route.id.slice(0, 8)}.`,
        ],
        data_quality: preserveDegradedOrSimulatedQuality(
          this.getRouteDataQualityFromRouteData(route.routeData),
        ),
        optimization_status: 'degraded',
      },
      status: RouteStatus.PLANNED,
      workflowStatus: RouteWorkflowStatus.READY_FOR_DISPATCH,
      totalDistanceKm: null,
      totalDurationMinutes: null,
      jobCount: childJobIds.length,
      polyline: null,
      color: this.getNextRouteColor(),
      eta: null,
      notes: `Split from route ${route.id}`,
    });
    this.syncPersistedWorkflowStatus(childRoute as Route);
    const savedChildRoute = await routes.save(childRoute);

    route.jobIds = parentJobIds;
    route.jobCount = parentJobIds.length;
    this.syncPersistedWorkflowStatus(route);
    await routes.save(route);

    const claim = await manager.getRepository(Job)
      .createQueryBuilder()
      .update()
      .set({ assignedRouteId: savedChildRoute.id, status: JobStatus.ASSIGNED })
      .where('id IN (:...ids)', { ids: childJobIds })
      .andWhere('organization_id = :organizationId', { organizationId: route.organizationId })
      .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :sourceRouteId)', {
        sourceRouteId: route.id,
      })
      .execute();
    if (claim.affected !== childJobIds.length) {
      throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
    }
    if (childStops.length > 0) {
      const stops = manager.getRepository(RouteRunStop);
      for (const stop of childStops) {
        const moved = await stops.update({ id: stop.id, routeId: route.id,
          organizationId: route.organizationId }, { routeId: savedChildRoute.id });
        if (moved.affected !== 1) {
          throw new BadRequestException('Route stops changed while editing; refresh and retry');
        }
      }
      await this.resequenceFutureRerouteStops(manager, route, parentJobIds);
      await this.resequenceFutureRerouteStops(manager,
        savedChildRoute as Route & { organizationId: string }, childJobIds);
    }

    return {
      childRoute: savedChildRoute,
      parentJobIds,
      childJobIds,
    };
  }

  async getRerouteHistory(routeId: string, actor?: DispatchActorContext): Promise<RerouteRequest[]> {
    await this.findOne(routeId, actor);
    return this.rerouteRequestRepository.find({
      where: { routeId, ...(actor?.organizationId ? { organizationId: actor.organizationId } : {}) } as any,
      order: { createdAt: 'DESC' },
    });
  }

  async requestReroute(
    routeId: string,
    dto: RequestRerouteDto,
    actor?: DispatchActorContext,
  ): Promise<RerouteRequest> {
    const { saved, updatedRoute } = await this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
    const now = new Date();
    validateRerouteActionPayload(dto.action as RerouteAction, dto.requestPayload, route);

    const rerouteRequests = manager.getRepository(RerouteRequest);
    const existingOpen = await rerouteRequests.findOne({
      where: {
        routeId,
        status: In(['requested', 'approved']),
        organizationId: route.organizationId,
      },
      order: { createdAt: 'DESC' },
    });

    if (existingOpen) {
      throw new BadRequestException(
        `Route ${routeId} already has a pending reroute request (${existingOpen.id})`,
      );
    }

    const beforeSnapshot = this.buildRouteSnapshot(route);
    if (hasVerifiedRoadNetworkRouteEvidence(route.routeData)) {
      await this.ensureRouteVersionBackfill(route, actor, manager);
    }
    const simulatedAfterSnapshot = this.buildAfterSnapshotFromSimulation(
      beforeSnapshot,
      dto.action as RerouteAction,
      dto.requestPayload || {},
    );
    const requestConstraintDiagnostics = await this.computeRerouteConstraintDiagnostics({
      route,
      action: dto.action as RerouteAction,
      payload: dto.requestPayload || {},
      beforeSnapshot,
      afterSnapshot: simulatedAfterSnapshot,
    });
    const requestImpactSummary = this.computeImpactSummary(
      beforeSnapshot,
      simulatedAfterSnapshot,
    );
    const rerouteRequest = rerouteRequests.create({
      routeId,
      organizationId: route.organizationId || null,
      exceptionCategory: dto.exceptionCategory as RerouteExceptionCategory,
      action: dto.action as RerouteAction,
      status: 'requested',
      reason: dto.reason,
      requestPayload: dto.requestPayload || null,
      plannerDiagnostics: {
        ...(dto.plannerDiagnostics || {}),
        advancedConstraints: requestConstraintDiagnostics,
        alternatives: buildRerouteAlternatives(
          dto.action as RerouteAction,
          requestConstraintDiagnostics,
          requestImpactSummary,
        ),
        feasibilitySummary: {
          score: requestConstraintDiagnostics.feasibilityScore,
          feasible: requestConstraintDiagnostics.feasible,
        },
      },
      beforeSnapshot,
      requesterId: this.getActorUserId(actor) || dto.requesterId || null,
      requestedAt: now,
    });

    const saved = await rerouteRequests.save(rerouteRequest);

    route.routeData = {
      ...(route.routeData || {}),
      constraint_pack_id:
        typeof dto.requestPayload?.constraintPackId === 'string'
          ? dto.requestPayload.constraintPackId
          : route.routeData?.constraint_pack_id || null,
      reroute_state: 'requested',
      pending_reroute_request_id: saved.id,
      exception_category: dto.exceptionCategory,
      rerouting: true,
      warnings: [
        ...(Array.isArray(route.routeData?.warnings) ? route.routeData.warnings : []),
        `Reroute requested (${dto.action}) due to ${dto.exceptionCategory}.`,
      ],
      data_quality:
        route.status === RouteStatus.IN_PROGRESS
          ? this.getRouteDataQualityFromRouteData(route.routeData) === 'live'
            ? 'degraded'
            : this.getRouteDataQualityFromRouteData(route.routeData)
          : this.getRouteDataQualityFromRouteData(route.routeData),
      optimization_status:
        this.getOptimizationStatusFromRouteData(route.routeData) === 'optimized'
          ? 'degraded'
          : this.getOptimizationStatusFromRouteData(route.routeData),
    };
    this.syncPersistedWorkflowStatus(route);
    const updatedRoute = await manager.getRepository(Route).save(route);
    await this.logDispatchEvent({
      organizationId: route.organizationId,
      routeId,
      source: 'reroute',
      level: 'warning',
      code: 'REROUTE_REQUESTED',
      eventType: 'REROUTE_REQUESTED',
      message: `Reroute requested (${dto.action}) due to ${dto.exceptionCategory}`,
      payload: {
        requestId: saved.id,
        action: dto.action,
        exceptionCategory: dto.exceptionCategory,
        reasonCodes: requestConstraintDiagnostics.reasonCodes,
        selectedPackId: requestConstraintDiagnostics.selectedPackId,
        reasonCode: requestConstraintDiagnostics.reasonCodes[0] || null,
      },
      reasonCode: requestConstraintDiagnostics.reasonCodes[0] || null,
      action: dto.action,
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
      packId: requestConstraintDiagnostics.selectedPackId,
    }, manager);

    return { saved, updatedRoute };
    });
    this.dispatchGateway.emitRouteUpdated(updatedRoute);
    return saved;
  }

  async approveReroute(
    routeId: string,
    requestId: string,
    dto: ReviewRerouteDto,
    actor?: DispatchActorContext,
  ): Promise<RerouteRequest> {
    const { saved, updatedRoute } = await this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
    const request = await this.findRerouteRequest(
      routeId,
      requestId,
      route.organizationId,
      manager,
    );

    if (request.status !== 'requested') {
      throw new BadRequestException(
        `Cannot approve reroute request in status ${request.status}`,
      );
    }

    request.status = 'approved';
    request.reviewerId = this.getActorUserId(actor) || dto.reviewerId || null;
    request.reviewNote = dto.reviewNote || null;
    request.reviewedAt = new Date();
    const saved = await manager.getRepository(RerouteRequest).save(request);

    route.routeData = {
      ...(route.routeData || {}),
      reroute_state: 'approved',
      pending_reroute_request_id: request.id,
      rerouting: true,
      warnings: [
        ...(Array.isArray(route.routeData?.warnings) ? route.routeData.warnings : []),
        `Reroute request ${request.id.slice(0, 8)} approved.`,
      ],
    };
    this.syncPersistedWorkflowStatus(route);
    const updatedRoute = await manager.getRepository(Route).save(route);
    await this.logDispatchEvent({
      organizationId: route.organizationId,
      routeId,
      source: 'reroute',
      level: 'info',
      code: 'REROUTE_APPROVED',
      eventType: 'REROUTE_APPROVED',
      message: `Reroute request ${request.id} approved`,
      payload: { requestId: request.id },
      action: request.action,
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
    }, manager);

    return { saved, updatedRoute };
    });
    this.dispatchGateway.emitRouteUpdated(updatedRoute);
    return saved;
  }

  async rejectReroute(
    routeId: string,
    requestId: string,
    dto: ReviewRerouteDto,
    actor?: DispatchActorContext,
  ): Promise<RerouteRequest> {
    const { saved, updatedRoute } = await this.withActiveLockedRoute(routeId, actor, async (manager, route) => {
    const request = await this.findRerouteRequest(
      routeId,
      requestId,
      route.organizationId,
      manager,
    );

    if (request.status !== 'requested') {
      throw new BadRequestException(
        `Cannot reject reroute request in status ${request.status}`,
      );
    }

    request.status = 'rejected';
    request.reviewerId = this.getActorUserId(actor) || dto.reviewerId || null;
    request.reviewNote = dto.reviewNote || null;
    request.reviewedAt = new Date();
    const saved = await manager.getRepository(RerouteRequest).save(request);

    route.routeData = {
      ...(route.routeData || {}),
      reroute_state: 'rejected',
      pending_reroute_request_id: null,
      rerouting: false,
      warnings: [
        ...(Array.isArray(route.routeData?.warnings) ? route.routeData.warnings : []),
        `Reroute request ${request.id.slice(0, 8)} rejected.`,
      ],
    };
    this.syncPersistedWorkflowStatus(route);
    const updatedRoute = await manager.getRepository(Route).save(route);
    await this.logDispatchEvent({
      organizationId: route.organizationId,
      routeId,
      source: 'reroute',
      level: 'info',
      code: 'REROUTE_REJECTED',
      eventType: 'REROUTE_REJECTED',
      message: `Reroute request ${request.id} rejected`,
      payload: { requestId: request.id },
      action: request.action,
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
    }, manager);

    return { saved, updatedRoute };
    });
    this.dispatchGateway.emitRouteUpdated(updatedRoute);
    return saved;
  }

  async applyReroute(
    routeId: string,
    requestId: string,
    dto: ApplyRerouteDto,
    actor?: DispatchActorContext,
  ): Promise<RerouteRequest> {
    const visibleRoute = await this.findOne(routeId, actor);
    await this.assertRoutePreflightActive(visibleRoute);
    const visibleRequest = await this.rerouteRequestRepository.findOne({
      where: { id: requestId, routeId, organizationId: visibleRoute.organizationId },
    });
    if (!visibleRequest) throw new NotFoundException(`Reroute request ${requestId} not found for route ${routeId}`);
    const preflightPayload = { ...(visibleRequest.requestPayload || {}), ...(dto.appliedPayload || {}) };
    const targetRouteId = visibleRequest.action === 'reassign_stop_to_route' &&
      typeof preflightPayload.targetRouteId === 'string' ? preflightPayload.targetRouteId : null;
    if (targetRouteId === routeId) throw new BadRequestException('Target route must differ from source route');
    const visibleTarget = targetRouteId ? await this.findOne(targetRouteId, actor) : null;
    type ApplyResult = { saved?: RerouteRequest; updatedRoute?: Route; updatedTarget?: Route;
      childRoute?: Route; blockedError?: BadRequestException };
    const applyLocked = async (
      manager: EntityManager,
      route: Route & { organizationId: string },
      targetRoute?: Route,
    ): Promise<ApplyResult> => {
    const request = await this.findRerouteRequest(routeId, requestId, route.organizationId, manager);
    if (request.status !== 'approved') {
      throw new BadRequestException(
        `Cannot apply reroute request in status ${request.status}`,
      );
    }

    const beforeSnapshot = this.buildRouteSnapshot(route);
    const appliedPayload = dto.appliedPayload || {};
    const effectivePayload = {
      ...(request.requestPayload || {}),
      ...appliedPayload,
    };
    validateRerouteActionPayload(request.action as RerouteAction, effectivePayload, route);
    if (request.action === 'reassign_stop_to_route' &&
        (!targetRoute || effectivePayload.targetRouteId !== targetRoute.id)) {
      throw new BadRequestException('Target route changed while applying reroute; refresh and retry');
    }
    const sourceJobs = await this.lockRouteJobsForMutation(manager, route, route.jobIds);
    const selectedJobIds = request.action === 'split_route'
      ? splitRouteJobIds(route.jobIds, effectivePayload.splitAtIndex).childJobIds
      : ['remove_stop', 'reassign_stop_to_route'].includes(request.action) &&
        typeof effectivePayload.jobId === 'string' ? [effectivePayload.jobId] : [];
    if (sourceJobs.some((job) => selectedJobIds.includes(job.id) &&
      [JobStatus.COMPLETED, JobStatus.CANCELLED, JobStatus.FAILED, JobStatus.ARCHIVED]
        .includes(job.status))) {
      throw new BadRequestException('Only active jobs can be moved or removed');
    }
    if (targetRoute) {
      if (targetRoute.organizationId !== route.organizationId) throw new NotFoundException('Target route not found');
      await this.lockRouteJobsForMutation(manager, targetRoute, targetRoute.jobIds);
    }
    if (request.action === 'split_route' || request.action === 'reassign_stop_to_route') {
      requireSolvedCargo(sourceJobs.filter((job) => selectedJobIds.includes(job.id)), route.routeData?.cargoInputs);
    }
    const simulatedAfterSnapshot = this.buildAfterSnapshotFromSimulation(
      beforeSnapshot,
      request.action as RerouteAction,
      effectivePayload,
    );
    const constraintDiagnostics = await this.computeRerouteConstraintDiagnostics({
      route,
      action: request.action as RerouteAction,
      payload: effectivePayload,
      beforeSnapshot,
      afterSnapshot: simulatedAfterSnapshot,
    });
    const overrideRequested = dto.overrideRequested === true;
    const overrideReason = (dto.overrideReason || '').trim();
    const overrideIdentity = resolveAuthenticatedOverrideIdentity(actor);
    const overrideActor = overrideIdentity.actor;
    const overrideActorUserId = overrideIdentity.actorUserId;
    const overrideActorRole = overrideIdentity.role;
    if (!constraintDiagnostics.feasible && !overrideRequested) {
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId,
        source: 'reroute',
        level: 'error',
        code: 'REROUTE_APPLY_BLOCKED_CONSTRAINTS',
        eventType: 'REROUTE_APPLY_BLOCKED_CONSTRAINTS',
        message: `Reroute apply blocked for ${request.action}`,
        payload: {
          requestId: request.id,
          reasonCodes: constraintDiagnostics.reasonCodes,
          infeasibleJobReasonCodes: constraintDiagnostics.infeasibleJobReasonCodes,
          selectedPackId: constraintDiagnostics.selectedPackId,
        },
        reasonCode: constraintDiagnostics.reasonCodes[0] || null,
        action: request.action,
        packId: constraintDiagnostics.selectedPackId,
      }, manager);
      return { blockedError: new BadRequestException(
        `Reroute apply blocked by constraints: ${constraintDiagnostics.reasonCodes.join(', ')}`,
      ) };
    }
    validateRerouteOverride({
      overrideRequested,
      overrideReason,
      overrideActorRole,
      blockedReasonCodes: constraintDiagnostics.reasonCodes,
    });
    if (!constraintDiagnostics.feasible && overrideRequested) {
      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId,
        source: 'reroute',
        level: 'warning',
        code: 'REROUTE_APPLY_OVERRIDE_APPROVED',
        eventType: 'REROUTE_APPLY_OVERRIDE_APPROVED',
        message: `Operator override applied for infeasible reroute action ${request.action}`,
        payload: {
          requestId: request.id,
          overrideActor,
          overrideReason,
          reasonCodes: constraintDiagnostics.reasonCodes,
          overrideActorRole,
        },
        reasonCode: constraintDiagnostics.reasonCodes[0] || null,
        action: request.action,
        actor: overrideActor,
        actorUserId: overrideActorUserId,
        packId: constraintDiagnostics.selectedPackId,
      }, manager);
    }

    await this.ensureRerouteDraftVersion(route, actor, 'apply_reroute', manager);
    let updatedTarget: Route | undefined;
    let childRoute: Route | undefined;

    // Deterministic reroute actions for this sprint foundation.
    if (
      request.action === 'reorder_stops' &&
      Array.isArray(effectivePayload.newJobOrder)
    ) {
      const newJobOrder = effectivePayload.newJobOrder as string[];
      const priorJobOrder = [...route.jobIds];
      const invalidJobs = newJobOrder.filter((jobId) => !route.jobIds.includes(jobId));
      if (invalidJobs.length > 0 || newJobOrder.length !== route.jobIds.length ||
          new Set(newJobOrder).size !== route.jobIds.length) {
        throw new BadRequestException('Invalid newJobOrder for reorder_stops');
      }
      route.jobIds = newJobOrder;
      await this.resequenceFutureRerouteStops(manager, route, newJobOrder, priorJobOrder);
    } else if (request.action === 'remove_stop' && typeof effectivePayload.jobId === 'string') {
      const removedStops = await this.lockFutureRerouteStops(manager, route, [effectivePayload.jobId]);
      route.jobIds = route.jobIds.filter((id) => id !== effectivePayload.jobId);
      route.jobCount = route.jobIds.length;
      const release = await manager.getRepository(Job)
        .createQueryBuilder()
        .update()
        .set({ status: JobStatus.PENDING, assignedRouteId: null })
        .where('id = :id', { id: effectivePayload.jobId })
        .andWhere('organization_id = :organizationId', { organizationId: route.organizationId })
        .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :sourceRouteId)', {
          sourceRouteId: route.id,
        })
        .execute();
      if (release.affected !== 1) throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
      if (removedStops.length > 0) {
        const stops = manager.getRepository(RouteRunStop);
        const stopEvents = manager.getRepository(StopEvent);
        const departedAt = new Date();
        for (const stop of removedStops) {
          const skipped = await stops.update({ id: stop.id, routeId: route.id,
            organizationId: route.organizationId }, { status: 'SKIPPED', actualDeparture: departedAt });
          if (skipped.affected !== 1) throw new BadRequestException('Route stops changed while editing; refresh and retry');
          await stopEvents.save(stopEvents.create({
            organizationId: route.organizationId,
            routeRunStopId: stop.id,
            eventType: 'SKIPPED',
            actorUserId: this.getActorUserId(actor),
            payload: { action: 'remove_stop', requestId: request.id, jobId: stop.jobId },
          }));
        }
      }
    } else if (request.action === 'hold_stop' && typeof effectivePayload.jobId === 'string') {
      const heldJobId = effectivePayload.jobId;
      const priorJobOrder = [...route.jobIds];
      route.jobIds = [...route.jobIds.filter((id) => id !== heldJobId), heldJobId];
      await this.resequenceFutureRerouteStops(manager, route, route.jobIds, priorJobOrder);
    } else if (
      request.action === 'reassign_driver' &&
      typeof effectivePayload.driverId === 'string'
    ) {
      const driver = await manager.getRepository(Driver).findOne({
        where: {
          id: effectivePayload.driverId,
          organizationId: route.organizationId,
        },
      });
      if (!driver) {
        throw new BadRequestException(`Driver not found: ${effectivePayload.driverId}`);
      }
      route.driverId = effectivePayload.driverId;
    } else if (
      request.action === 'reassign_stop_to_route' &&
      typeof effectivePayload.jobId === 'string'
    ) {
      if (!targetRoute) {
        throw new BadRequestException('Target route not found');
      }
      if ([RouteStatus.COMPLETED, RouteStatus.CANCELLED].includes(targetRoute.status)) {
        throw new BadRequestException(
          `Cannot move stop to ${targetRoute.status} target route`,
        );
      }
      if (targetRoute.jobIds.includes(effectivePayload.jobId)) {
        throw new BadRequestException('Target route already lists the selected job');
      }
      const movedStops = await this.lockFutureRerouteStops(manager, route, [effectivePayload.jobId]);
      await this.ensureRerouteDraftVersion(
        targetRoute,
        actor,
        'apply_reroute_target_route',
        manager,
      );
      route.jobIds = route.jobIds.filter((id) => id !== effectivePayload.jobId);
      route.jobCount = route.jobIds.length;
      this.syncPersistedWorkflowStatus(route);

      targetRoute.jobIds = Array.from(
        new Set([...(targetRoute.jobIds || []), effectivePayload.jobId]),
      );
      targetRoute.jobCount = targetRoute.jobIds.length;
      if (route.routeData) {
        targetRoute.routeData ??= {};
        transferSignatureInput(route.routeData, targetRoute.routeData, effectivePayload.jobId);
      }
      targetRoute.routeData = {
        ...(targetRoute.routeData || {}),
        data_quality: preserveDegradedOrSimulatedQuality(
          this.getRouteDataQualityFromRouteData(targetRoute.routeData)),
        optimization_status: 'degraded',
        warnings: [
          ...(Array.isArray(targetRoute.routeData?.warnings) ? targetRoute.routeData.warnings : []),
          `Stop ${effectivePayload.jobId} reassigned from route ${route.id.slice(0, 8)}.`,
        ],
      };
      targetRoute.polyline = null;
      targetRoute.eta = null;
      targetRoute.totalDistanceKm = null;
      targetRoute.totalDurationMinutes = null;
      delete targetRoute.routeData.solvedDurationSeconds;
      this.syncPersistedWorkflowStatus(targetRoute);
      updatedTarget = await manager.getRepository(Route).save(targetRoute);

      const claim = await manager.getRepository(Job)
        .createQueryBuilder()
        .update()
        .set({ status: targetRoute.status === RouteStatus.IN_PROGRESS
          ? JobStatus.IN_PROGRESS : JobStatus.ASSIGNED, assignedRouteId: targetRoute.id })
        .where('id = :id', { id: effectivePayload.jobId })
        .andWhere('organization_id = :organizationId', { organizationId: route.organizationId })
        .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :sourceRouteId)', {
          sourceRouteId: route.id,
        })
        .execute();
      if (claim.affected !== 1) throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
      if (movedStops.length > 0) {
        const stops = manager.getRepository(RouteRunStop);
        const targetStops = await stops.createQueryBuilder('stop')
          .where('stop.routeId = :routeId', { routeId: targetRoute.id })
          .andWhere('stop.organizationId = :organizationId', { organizationId: route.organizationId })
          .orderBy('stop.id', 'ASC')
          .setLock('pessimistic_write')
          .getMany();
        const temporaryBase = Math.max(targetStops.length, 0,
          ...targetStops.map((stop) => stop.stopSequence)) + movedStops.length + 1;
        if (temporaryBase + movedStops.length > 2_147_483_647) {
          throw new BadRequestException('Route stop sequence limit exceeded');
        }
        for (const [index, stop] of movedStops.entries()) {
          const moved = await stops.update({ id: stop.id, routeId: route.id,
            organizationId: route.organizationId }, {
            routeId: targetRoute.id, stopSequence: temporaryBase + index,
          });
          if (moved.affected !== 1) {
            throw new BadRequestException('Route stops changed while editing; refresh and retry');
          }
        }
        await this.resequenceFutureRerouteStops(manager, route, route.jobIds);
        await this.resequenceFutureRerouteStops(manager,
          targetRoute as Route & { organizationId: string }, targetRoute.jobIds);
      }

      await this.logDispatchEvent({
        organizationId: route.organizationId,
        routeId: targetRoute.id,
        source: 'reroute',
        level: 'info',
        code: 'REROUTE_STOP_REASSIGNED_TO_ROUTE',
        eventType: 'REROUTE_STOP_REASSIGNED_TO_ROUTE',
        message: `Stop ${effectivePayload.jobId} moved from ${route.id} to ${targetRoute.id}`,
        payload: {
          sourceRouteId: route.id,
          targetRouteId: targetRoute.id,
          jobId: effectivePayload.jobId,
        },
      }, manager);
    } else if (request.action === 'split_route') {
      const split = await this.executeSplitRoute(route, effectivePayload, manager);
      childRoute = split.childRoute;
      route.routeData = {
        ...(route.routeData || {}),
        split_route_child_route_id: childRoute.id,
        split_route_moved_job_ids: split.childJobIds,
      };
    }

    if (request.action !== 'reassign_driver') {
      // Reroute apply has not obtained a new road solve for this stop geometry
      // or hold. It cannot keep the old return time as an availability guarantee.
      route.totalDurationMinutes = null;
      route.eta = null;
      if (route.routeData) delete route.routeData.solvedDurationSeconds;
    }
    request.status = 'applied';
    request.appliedBy = this.getActorUserId(actor);
    request.appliedAt = new Date();
    request.afterSnapshot = this.buildRouteSnapshot(route);
    request.impactSummary = this.computeImpactSummary(beforeSnapshot, request.afterSnapshot);
    request.plannerDiagnostics = {
      ...(request.plannerDiagnostics || {}),
      advancedConstraints: constraintDiagnostics,
      alternatives: buildRerouteAlternatives(
        request.action as RerouteAction,
        constraintDiagnostics,
        request.impactSummary as any,
      ),
      feasibilitySummary: {
        score: constraintDiagnostics.feasibilityScore,
        feasible: constraintDiagnostics.feasible,
      },
      override: !constraintDiagnostics.feasible && overrideRequested
        ? {
            applied: true,
            actor: overrideActor,
            reason: overrideReason,
            appliedAt: new Date().toISOString(),
            blockedReasonCodes: constraintDiagnostics.reasonCodes,
          }
        : undefined,
    };
    if (Object.keys(effectivePayload).length > 0) {
      request.requestPayload = {
        ...(request.requestPayload || {}),
        appliedPayload: effectivePayload,
      };
    }
    const saved = await manager.getRepository(RerouteRequest).save(request);

    route.routeData = {
      ...(route.routeData || {}),
      reroute_state: 'applied',
      pending_reroute_request_id: null,
      last_applied_reroute_request_id: request.id,
      rerouting: false,
      data_quality: preserveDegradedOrSimulatedQuality(
        this.getRouteDataQualityFromRouteData(route.routeData),
      ),
      optimization_status: 'degraded',
      warnings: [
        ...(Array.isArray(route.routeData?.warnings) ? route.routeData.warnings : []),
        `Reroute request ${request.id.slice(0, 8)} applied.`,
      ],
      reroute_impact_summary: saved.impactSummary || null,
      planner_diagnostics: request.plannerDiagnostics || null,
    };
    this.syncPersistedWorkflowStatus(route);
    const updatedRoute = await manager.getRepository(Route).save(route);
    await this.logDispatchEvent({
      organizationId: route.organizationId,
      routeId,
      source: 'reroute',
      level: 'warning',
      code: 'REROUTE_APPLIED',
      eventType: 'REROUTE_APPLIED',
      message: `Reroute request ${request.id} applied (${request.action})`,
      payload: {
        requestId: request.id,
        action: request.action,
        impactSummary: saved.impactSummary,
        reasonCodes: constraintDiagnostics.reasonCodes,
        overrideApplied: !constraintDiagnostics.feasible && overrideRequested,
        overrideActor: !constraintDiagnostics.feasible && overrideRequested ? overrideActor : null,
        reasonCode: constraintDiagnostics.reasonCodes[0] || null,
        selectedPackId: constraintDiagnostics.selectedPackId,
      },
      reasonCode: constraintDiagnostics.reasonCodes[0] || null,
      action: request.action,
      actor: !constraintDiagnostics.feasible && overrideRequested ? overrideActor : this.getActorLabel(actor),
      actorUserId:
        !constraintDiagnostics.feasible && overrideRequested
          ? overrideActorUserId
          : this.getActorUserId(actor),
      packId: constraintDiagnostics.selectedPackId,
    }, manager);

    await this.checkOperationalReservation(manager, updatedRoute);
    if (updatedTarget) await this.checkOperationalReservation(manager, updatedTarget);
    return { saved, updatedRoute, updatedTarget, childRoute };
    };
    const result = visibleTarget
      ? await this.withActiveLockedRoutePair(visibleRoute, visibleTarget,
          (manager, source, target) => applyLocked(manager, source as Route & { organizationId: string }, target))
      : await this.withActiveLockedRoute(routeId, actor, (manager, route) => applyLocked(manager, route), true);
    if (result.blockedError) throw result.blockedError;
    if (!result.saved || !result.updatedRoute) {
      throw new BadRequestException('Reroute apply did not produce a result');
    }
    if (result.updatedTarget) this.dispatchGateway.emitRouteUpdated(result.updatedTarget);
    if (result.childRoute) this.dispatchGateway.emitRouteCreated(result.childRoute);
    this.dispatchGateway.emitRouteUpdated(result.updatedRoute);
    return result.saved;
  }

  /**
   * Get statistics
   */
  async getStatistics(actor?: DispatchActorContext) {
    if (!actor?.organizationId) {
      throw new ForbiddenException('Organization scope required');
    }

    const [byStatus, total] = await Promise.all([
      this.routeRepository
        .createQueryBuilder('route')
        .where('route.organizationId = :organizationId', { organizationId: actor.organizationId })
        .select('route.status', 'status')
        .addSelect('COUNT(*)', 'count')
        .groupBy('route.status')
        .getRawMany(),
      this.routeRepository.count({ where: { organizationId: actor.organizationId } as any }),
    ]);

    return {
      byStatus: byStatus.reduce(
        (acc, { status, count }) => ({ ...acc, [status]: parseInt(count) }),
        {},
      ),
      total,
    };
  }
}
