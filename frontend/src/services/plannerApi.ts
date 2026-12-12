import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  evaluateJobRoutingReadiness,
  evaluateVehicleLoadFit,
  getOptimizationObjectiveLabel,
  normalizeOptimizationObjective,
  unwrapApiData,
  type OptimizationObjective,
} from '@shared/contracts';
import type { DispatchJob } from '../types/dispatch';
import { isPreview, previewState } from './api.preview';
import { apiFetch } from './api.session';
import type {
  JsonRecord,
  PlannerRoutePlan,
  PlannerRoutePlanGroup,
  PlannerRoutePlanStop,
} from './api.types';
import { isRecord } from './api.types';
import { queryKeys } from './queryKeys';

export type {
  PlannerRoutePlan,
  PlannerRoutePlanGroup,
  PlannerRoutePlanStop,
} from './api.types';

type PlannerViewResponse = {
  plan?: PlannerRoutePlan | null;
  groups: PlannerRoutePlanGroup[];
  stops: PlannerRoutePlanStop[];
  unassignedJobs: DispatchJob[];
};

type PlannerMutationResult = {
  routePlan?: PlannerRoutePlan | null;
  plan?: PlannerRoutePlan | null;
  groups: PlannerRoutePlanGroup[];
  stops: PlannerRoutePlanStop[];
  unassignedJobs?: DispatchJob[];
  warnings?: Array<string | JsonRecord>;
};

type PublishRoutePlanResult = {
  ok?: boolean;
  routePlan?: PlannerRoutePlan | null;
  routeRuns?: unknown[];
};

export type { PublishRoutePlanResult };

export type PlannerPublishDecision = {
  id: string;
  decision: 'accepted_risk' | 'resolved';
  blockerCode: string;
  reason: string;
  actorId?: string | null;
  jobId?: string | null;
  groupId?: string | null;
  warningIndex?: number | null;
  createdAt: string;
};

export type PlannerPublishBlocker = {
  code: string;
  message: string;
  severity: 'blocking';
  canAcceptRisk: boolean;
  groupId?: string;
  jobId?: string;
  warningIndex?: number;
  acceptedDecision?: PlannerPublishDecision;
};

export type PlannerPublishReadiness = {
  ok: boolean;
  routePlanId: string;
  ready: boolean;
  blockers: PlannerPublishBlocker[];
  blockingBlockers: PlannerPublishBlocker[];
  decisions: PlannerPublishDecision[];
  summary: {
    blockerCount: number;
    blockingCount: number;
    acceptedRiskCount: number;
  };
};

export type DriverFamiliarityCandidate = {
  driverId: string;
  eligible: boolean;
  bars: 0 | 1 | 2 | 3;
  coveragePercent: number;
  familiarStopCount: number;
  targetStopCount: number;
  nearbyHistoricalVisitCount: number;
  historicalRouteCount: number;
  historicalStopCount: number;
  latestCompletedAt: string | null;
};

export type RouteDriverFamiliarity = {
  groupId: string;
  locatedStopCount: number;
  status: 'supported' | 'insufficient_route_locations' | 'insufficient_driver_history';
  recommendedDriverId: string | null;
  candidates: DriverFamiliarityCandidate[];
};

export type DriverFamiliarityResponse = {
  ok: boolean;
  source: 'completed_route_history' | 'preview_sample';
  routePlanId: string;
  serviceDate: string;
  lookbackDays: number;
  radiusKm: number;
  thresholds: {
    minimumCompletedRoutes: number;
    minimumServicedStops: number;
  };
  history: {
    completedRouteCount: number;
    servicedLocatedStopCount: number;
    routeLimitReached: boolean;
  };
  recommendations: RouteDriverFamiliarity[];
};

export type PreviewDriverFamiliarityContext = {
  serviceDate: string;
  groups: Array<Pick<PlannerRoutePlanGroup, 'id'>>;
  stops: Array<Pick<PlannerRoutePlanStop, 'routePlanGroupId'>>;
  driverIds: string[];
};

const PREVIEW_ROUTE_PLAN_ID = 'preview-plan-1';
const previewPlannerLocks = new Map<string, boolean>();
let previewPlannerServiceDate = new Date().toISOString().slice(0, 10);
let previewPlannerObjective: OptimizationObjective = 'balanced';

const previewVehicleColors = ['#B97129', '#59729B', '#6E8B67', '#B74D47', '#8E658D'];

const buildPreviewStopId = (routeId: string, jobId: string) => `${routeId}::${jobId}`;

const findPreviewJob = (jobId: string) =>
  previewState.jobs.find((job) => job.id === jobId);

const previewJobCoordinate = (jobId: string) => {
  const job = findPreviewJob(jobId);
  const location = job?.deliveryLocation || job?.pickupLocation;
  if (
    location &&
    typeof location.lat === 'number' &&
    typeof location.lng === 'number'
  ) {
    return location;
  }
  return null;
};

const previewDistanceKm = (
  left: { lat: number; lng: number },
  right: { lat: number; lng: number },
) => {
  const latDelta = left.lat - right.lat;
  const lngDelta = left.lng - right.lng;
  return Math.sqrt(latDelta * latDelta + lngDelta * lngDelta) * 111;
};

const previewSpeedBandKph = (distanceKm: number) => {
  if (distanceKm < 2) return 20;
  if (distanceKm < 8) return 30;
  if (distanceKm < 20) return 42;
  return 58;
};

const previewTravelMinutes = (
  left: { lat: number; lng: number },
  right: { lat: number; lng: number },
) => {
  const distanceKm = previewDistanceKm(left, right);
  return (distanceKm / previewSpeedBandKph(distanceKm)) * 60;
};

const previewPriorityWeight = (priority?: string) => {
  switch (String(priority || '').toLowerCase()) {
    case 'urgent':
      return 4;
    case 'high':
      return 3;
    case 'normal':
      return 2;
    default:
      return 1;
  }
};

const previewVehicleCoordinate = (vehicleId?: string | null) => {
  const vehicle = previewState.vehicles.find((item) => item.id === vehicleId);
  const location = vehicle?.currentLocation;
  if (
    location &&
    typeof location.lat === 'number' &&
    typeof location.lng === 'number'
  ) {
    return { lat: location.lat, lng: location.lng };
  }
  return { lat: 39.7392, lng: -104.9903 };
};

const rebuildPreviewRouteArtifacts = (routeId: string) => {
  const route = previewState.routes.find((item) => item.id === routeId);
  if (!route) return;

  const jobs = route.jobIds
    .map((jobId) => findPreviewJob(jobId))
    .filter(Boolean) as DispatchJob[];
  const coordinates = jobs
    .map((job) => job.deliveryLocation || job.pickupLocation || null)
    .filter(
      (
        location,
      ): location is NonNullable<DispatchJob['deliveryLocation']> =>
        Boolean(location) &&
        typeof location?.lat === 'number' &&
        typeof location?.lng === 'number',
    );

  route.optimizedStops = jobs.map((job, index) => ({
    jobId: job.id,
    sequence: index + 1,
    address: job.deliveryAddress || job.pickupAddress || 'Address pending',
    location: previewJobCoordinate(job.id)
      ? {
          latitude: Number(previewJobCoordinate(job.id)?.lat || 0),
          longitude: Number(previewJobCoordinate(job.id)?.lng || 0),
        }
      : undefined,
  }));

  const previousRouteData = isRecord(route.routeData) ? route.routeData : {};
  route.routeData = {
    ...previousRouteData,
    planner_diagnostics: {
      objective_used: previewPlannerObjective,
      objective_label: getOptimizationObjectiveLabel(previewPlannerObjective),
      provenance: {
        solver: 'preview-heuristic',
        solver_version: 'preview-v1',
        matrix_provider: 'preview-estimated',
        matrix_mode: 'estimated',
        fallback_used: true,
        solve_duration_ms: 0,
        coordinate_coverage_percent: 100,
        location_count: coordinates.length,
      },
    },
    polyline: {
      coordinates: coordinates.map((location) => [location.lng, location.lat]),
    },
    route: jobs.map((job, index) => {
      const location = previewJobCoordinate(job.id);
      return {
        job_id: job.id,
        sequence: index + 1,
        address: job.deliveryAddress || job.pickupAddress || 'Address pending',
        latitude: location?.lat,
        longitude: location?.lng,
      };
    }),
  };
  route.totalDistanceKm = Number((Math.max(route.jobIds.length, 1) * 7.4).toFixed(1));
  route.totalDurationMinutes = route.jobIds.length * 14 + (route.jobIds.length ? 10 : 0);
  route.estimatedCapacity = 900 + route.jobIds.length * 180;
  route.optimizationStatus = 'optimized';
  route.dataQuality = 'degraded';
  route.planningWarnings = route.jobIds.length ? [] : ['No assigned jobs'];
};

const syncPreviewAssignments = () => {
  previewState.jobs.forEach((job) => {
    const owningRoute = previewState.routes.find((route) => route.jobIds.includes(job.id));
    job.assignedRouteId = owningRoute?.id || null;
    if (!job.status || job.status === 'archived') return;
    if (owningRoute) {
      job.status = 'pending';
    }
  });
  previewState.routes.forEach((route) => rebuildPreviewRouteArtifacts(route.id));
};

const buildPreviewPlannerView = (): PlannerViewResponse => {
  syncPreviewAssignments();

  const groups = previewState.routes.map((route, index) => ({
    id: route.id,
    routePlanId: PREVIEW_ROUTE_PLAN_ID,
    groupIndex: index + 1,
    label: `RT-${index + 1}`,
    driverId: route.driverId || undefined,
    vehicleId: route.vehicleId || undefined,
    totalDistanceKm: route.totalDistanceKm || 0,
    totalDurationMinutes: route.totalDurationMinutes || 0,
    serviceTimeMinutes: route.jobIds.length * 8,
    totalWeightKg: route.jobIds.length * 120,
    totalVolumeM3: Number((route.jobIds.length * 0.9).toFixed(1)),
    warnings: route.planningWarnings || [],
  })) satisfies PlannerRoutePlanGroup[];

  const stops = previewState.routes.flatMap((route) =>
    route.jobIds.map((jobId, stopIndex) => {
      const job = findPreviewJob(jobId);
      return {
        id: buildPreviewStopId(route.id, jobId),
        routePlanId: PREVIEW_ROUTE_PLAN_ID,
        routePlanGroupId: route.id,
        jobId,
        jobStopId: `${jobId}-stop`,
        stopSequence: stopIndex + 1,
        isLocked: previewPlannerLocks.get(buildPreviewStopId(route.id, jobId)) || false,
        plannedArrival:
          stopIndex === 0 ? new Date().toISOString() : null,
        plannedDeparture: null,
        metadata: {
          stopType: 'DELIVERY',
          address: job?.deliveryAddress || job?.pickupAddress || 'Address pending',
          color: previewVehicleColors[route.jobIds.length % previewVehicleColors.length],
        },
      } satisfies PlannerRoutePlanStop;
    }),
  );

  return {
    plan: {
      id: PREVIEW_ROUTE_PLAN_ID,
      serviceDate: previewPlannerServiceDate,
      status: 'draft',
      objective: previewPlannerObjective,
      metrics: {
        routeCount: groups.length,
        stopCount: stops.length,
        unassignedJobCount: previewState.jobs.filter((job) => !job.assignedRouteId).length,
      },
      warnings: [
        'Preview planner uses local seeded routes.',
        {
          type: 'OPTIMIZER_DEGRADED_MATRIX',
          solver: 'preview-heuristic',
          solverVersion: 'preview-v1',
          matrixProvider: 'preview-estimated',
          matrixMode: 'estimated',
          fallbackUsed: true,
          solveDurationMs: 0,
          coordinateCoveragePercent: 100,
          locationCount: stops.length,
        },
      ],
    },
    groups,
    stops,
    unassignedJobs: previewState.jobs.filter((job) => !job.assignedRouteId),
  };
};

const normalizePlannerView = (value: unknown): PlannerViewResponse => {
  const unwrapped = unwrapApiData<unknown>(value);
  const data = isRecord(unwrapped) ? unwrapped : {};
  const rawPlan =
    (data.routePlan as PlannerRoutePlan | null | undefined) ??
    (data.plan as PlannerRoutePlan | null | undefined) ??
    null;
  return {
    plan: rawPlan
      ? {
          ...rawPlan,
          status: String(rawPlan.status).toLowerCase(),
          objective: normalizeOptimizationObjective(rawPlan.objective),
        }
      : null,
    groups: Array.isArray(data.groups)
      ? (data.groups as PlannerRoutePlanGroup[])
      : Array.isArray(data.items)
        ? (data.items as PlannerRoutePlanGroup[])
        : [],
    stops: Array.isArray(data.stops) ? (data.stops as PlannerRoutePlanStop[]) : [],
    unassignedJobs: Array.isArray(data.unassignedJobs)
      ? (data.unassignedJobs as DispatchJob[])
      : [],
  };
};

const parsePreviewStop = (stopId: string) => {
  const [routeId, jobId] = stopId.split('::');
  if (!routeId || !jobId) {
    throw new Error(`Unknown preview stop ${stopId}`);
  }
  return { routeId, jobId };
};

const assertPreviewRouteConstraints = (
  route: (typeof previewState.routes)[number],
  jobIds: string[],
) => {
  if (!jobIds.length) return;
  const vehicle = previewState.vehicles.find((item) => item.id === route.vehicleId);
  if (!vehicle) throw new Error('Assign a vehicle before moving work into this route.');
  const driver = route.driverId
    ? previewState.drivers.find((item) => item.id === route.driverId) || null
    : null;
  const routeJobs = jobIds
    .map((jobId) => findPreviewJob(jobId))
    .filter((job): job is DispatchJob => Boolean(job));
  const fit = evaluateVehicleLoadFit({ vehicle, driver, jobs: routeJobs });
  if (!fit.fits) {
    throw new Error(fit.blockers[0]?.message || 'The route violates a fleet constraint.');
  }
  jobIds.forEach((jobId, index) => {
    const job = findPreviewJob(jobId);
    const position = job?.routingRequirements?.sequence?.position;
    if (position === 'first' && index !== 0) {
      throw new Error(`${job?.customerName || jobId} must be the first job on its route.`);
    }
    if (position === 'last' && index !== jobIds.length - 1) {
      throw new Error(`${job?.customerName || jobId} must be the last job on its route.`);
    }
  });
};

const movePreviewJobBetweenRoutes = (
  sourceRouteId: string,
  targetRouteId: string,
  jobId: string,
  targetSequence = 1,
) => {
  const sourceRoute = previewState.routes.find((route) => route.id === sourceRouteId);
  const targetRoute = previewState.routes.find((route) => route.id === targetRouteId);
  if (!sourceRoute || !targetRoute) {
    throw new Error('Preview route not found');
  }

  const nextTargetJobs = targetRoute.jobIds.filter((candidate) => candidate !== jobId);
  nextTargetJobs.splice(Math.max(0, targetSequence - 1), 0, jobId);
  const nextSourceJobs = sourceRoute.jobIds.filter((candidate) => candidate !== jobId);
  assertPreviewRouteConstraints(sourceRoute, nextSourceJobs);
  assertPreviewRouteConstraints(targetRoute, nextTargetJobs);
  sourceRoute.jobIds = nextSourceJobs;
  targetRoute.jobIds = nextTargetJobs;

  syncPreviewAssignments();
};

type PreviewRouteSeed = {
  id: string;
  vehicleId?: string;
  driverId?: string | null;
  anchor: { lat: number; lng: number };
  jobIds: string[];
  durationMinutes: number;
};

const buildPreviewRouteSeeds = (vehicleIds?: string[]) => {
  const selectedVehicles =
    vehicleIds && vehicleIds.length
      ? previewState.vehicles.filter((vehicle) => vehicleIds.includes(vehicle.id))
      : previewState.vehicles.slice(0, 3);

  return (
    selectedVehicles.length > 0
      ? selectedVehicles.map((vehicle, index) => ({
          id: previewState.routes[index]?.id || `route-preview-${index + 1}`,
          vehicleId: vehicle.id,
          driverId: previewState.drivers[index]?.id || null,
          anchor: previewVehicleCoordinate(vehicle.id),
          jobIds: [] as string[],
          durationMinutes: 0,
        }))
      : [
          {
            id: previewState.routes[0]?.id || 'route-preview-1',
            vehicleId: previewState.vehicles[0]?.id,
            driverId: null,
            anchor: previewVehicleCoordinate(previewState.vehicles[0]?.id),
            jobIds: [] as string[],
            durationMinutes: 0,
          },
        ]
  ) satisfies PreviewRouteSeed[];
};

const assignJobToPreviewSeed = (
  job: DispatchJob,
  seed: PreviewRouteSeed,
) => {
  const location = job.deliveryLocation || job.pickupLocation || seed.anchor;
  seed.jobIds.push(job.id);
  seed.durationMinutes +=
    previewTravelMinutes(seed.anchor, location) +
    Number(job.estimatedDuration || 10);
  seed.anchor = {
    lat: Number(location.lat || seed.anchor.lat),
    lng: Number(location.lng || seed.anchor.lng),
  };
};

const reserveMinimumStopsPerPreviewLane = (
  jobs: DispatchJob[],
  seeds: PreviewRouteSeed[],
  minimumStops: number,
) => {
  if (!seeds.length || jobs.length < seeds.length * minimumStops) {
    return jobs;
  }

  const remainingJobs = jobs.slice();
  const seedOrigins = new Map(
    seeds.map((seed) => [seed.id, { lat: seed.anchor.lat, lng: seed.anchor.lng }]),
  );
  seeds.forEach((seed) => {
    const seedOrigin = seedOrigins.get(seed.id) || seed.anchor;
    while (seed.jobIds.length < minimumStops && remainingJobs.length) {
      const bestIndex = remainingJobs.reduce((best, job, index) => {
        const bestJob = remainingJobs[best];
        const location = job.deliveryLocation || job.pickupLocation || seedOrigin;
        const bestLocation = bestJob.deliveryLocation || bestJob.pickupLocation || seedOrigin;
        const score =
          previewDistanceKm(seedOrigin, location) -
          previewPriorityWeight(job.priority) * 0.01;
        const bestScore =
          previewDistanceKm(seedOrigin, bestLocation) -
          previewPriorityWeight(bestJob.priority) * 0.01;
        return score < bestScore ? index : best;
      }, 0);
      const [nextJob] = remainingJobs.splice(bestIndex, 1);
      assignJobToPreviewSeed(nextJob, seed);
    }
  });

  return remainingJobs;
};

const assignPreviewJobsByObjective = (
  jobs: DispatchJob[],
  seeds: PreviewRouteSeed[],
  objective: OptimizationObjective,
) => {
  if (!seeds.length) return;

  const remainingJobs = reserveMinimumStopsPerPreviewLane(jobs, seeds, 10);
  const orderedJobs = remainingJobs
    .slice()
    .sort((left, right) => {
      const leftLocation =
        left.deliveryLocation || left.pickupLocation || seeds[0].anchor;
      const rightLocation =
        right.deliveryLocation || right.pickupLocation || seeds[0].anchor;
      const leftAnchorDistance = previewDistanceKm(seeds[0].anchor, leftLocation);
      const rightAnchorDistance = previewDistanceKm(seeds[0].anchor, rightLocation);
      const leftWindow =
        new Date(left.timeWindowStart || 0).getTime() || Number.MAX_SAFE_INTEGER;
      const rightWindow =
        new Date(right.timeWindowStart || 0).getTime() || Number.MAX_SAFE_INTEGER;

      if (objective === 'balanced') {
        return (
          previewPriorityWeight(right.priority) - previewPriorityWeight(left.priority) ||
          leftWindow - rightWindow ||
          leftAnchorDistance - rightAnchorDistance
        );
      }

      if (objective === 'speed') {
        return (
          leftWindow - rightWindow ||
          previewTravelMinutes(seeds[0].anchor, leftLocation) -
            previewTravelMinutes(seeds[0].anchor, rightLocation)
        );
      }

      return leftAnchorDistance - rightAnchorDistance || leftWindow - rightWindow;
    });

  orderedJobs.forEach((job) => {
    const location = job.deliveryLocation || job.pickupLocation || seeds[0].anchor;
    const targetSeed = seeds.reduce((best, candidate) => {
      const candidateDistance = previewDistanceKm(candidate.anchor, location);
      const bestDistance = previewDistanceKm(best.anchor, location);
      const candidateScore =
        objective === 'balanced'
          ? candidate.durationMinutes + candidateDistance * 2
          : objective === 'speed'
            ? candidate.durationMinutes + previewTravelMinutes(candidate.anchor, location)
            : candidateDistance + candidate.jobIds.length * 8;
      const bestScore =
        objective === 'balanced'
          ? best.durationMinutes + bestDistance * 2
          : objective === 'speed'
            ? best.durationMinutes + previewTravelMinutes(best.anchor, location)
            : bestDistance + best.jobIds.length * 8;
      return candidateScore < bestScore ? candidate : best;
    }, seeds[0]);

    assignJobToPreviewSeed(job, targetSeed);
  });
};

const generatePreviewDraft = (payload: {
  serviceDate: string;
  objective?: OptimizationObjective | string;
  jobIds?: string[];
  vehicleIds?: string[];
}) => {
  previewPlannerServiceDate = payload.serviceDate;
  previewPlannerObjective = normalizeOptimizationObjective(
    payload.objective || previewPlannerObjective,
  );

  const selectedJobs =
    payload.jobIds && payload.jobIds.length
      ? previewState.jobs.filter((job) => payload.jobIds?.includes(job.id))
      : previewState.jobs.slice();
  const routeSeeds = buildPreviewRouteSeeds(payload.vehicleIds);
  assignPreviewJobsByObjective(selectedJobs, routeSeeds, previewPlannerObjective);

  const nextRoutes = routeSeeds.map((seed, index) => ({
    id: seed.id,
    vehicleId: seed.vehicleId,
    driverId: seed.driverId || null,
    status: 'planned',
    workflowStatus: 'planned',
    jobIds: seed.jobIds,
    dataQuality: 'degraded' as const,
    optimizationStatus: 'optimized' as const,
    routeData: {
      planner_diagnostics: {
        objective_used: previewPlannerObjective,
        objective_label: getOptimizationObjectiveLabel(previewPlannerObjective),
      },
    },
    createdAt: previewState.routes[index]?.createdAt || new Date().toISOString(),
  }));

  previewState.routes.splice(0, previewState.routes.length, ...nextRoutes);
  syncPreviewAssignments();
};

const createPreviewResponse = (): PlannerMutationResult => {
  const view = buildPreviewPlannerView();
  return {
    routePlan: view.plan || null,
    plan: view.plan || null,
    groups: view.groups,
    stops: view.stops,
    unassignedJobs: view.unassignedJobs,
    warnings: view.plan?.warnings,
  };
};

const previewPublishDecisions = new Map<string, PlannerPublishDecision[]>();

const getPreviewPublishDecisions = (routePlanId: string) =>
  previewPublishDecisions.get(routePlanId) || [];

const withPreviewPublishDecisions = (
  routePlanId: string,
  blockers: PlannerPublishBlocker[],
) => {
  const decisions = getPreviewPublishDecisions(routePlanId);
  return blockers.map((blocker) => ({
    ...blocker,
    acceptedDecision: blocker.canAcceptRisk
      ? decisions.find((decision) => {
          if (decision.decision !== 'accepted_risk') return false;
          if (decision.blockerCode !== blocker.code) return false;
          if (blocker.jobId && decision.jobId !== blocker.jobId) return false;
          if (blocker.groupId && decision.groupId !== blocker.groupId) return false;
          if (
            blocker.warningIndex !== undefined &&
            decision.warningIndex !== blocker.warningIndex
          ) {
            return false;
          }
          return true;
        })
      : undefined,
  }));
};

const buildPreviewPublishReadiness = (): PlannerPublishReadiness => {
  const view = buildPreviewPlannerView();
  const blockers: PlannerPublishBlocker[] = [];
  const routePlanId = view.plan?.id || PREVIEW_ROUTE_PLAN_ID;
  const stopGroupIds = new Set(view.stops.map((stop) => stop.routePlanGroupId));
  view.groups.forEach((group) => {
    if (!stopGroupIds.has(group.id)) return;
    if (!group.vehicleId) {
      blockers.push({
        code: 'MISSING_VEHICLE',
        message: `${group.label || 'Route'} needs a vehicle before publish.`,
        severity: 'blocking',
        canAcceptRisk: false,
        groupId: group.id,
      });
    }
    if (!group.driverId) {
      blockers.push({
        code: 'MISSING_DRIVER',
        message: `${group.label || 'Route'} needs a driver before publish.`,
        severity: 'blocking',
        canAcceptRisk: false,
        groupId: group.id,
      });
    }
  });
  view.plan?.warnings?.forEach((warning, index) => {
    blockers.push({
      code: 'ROUTE_PLAN_WARNING',
      message: typeof warning === 'string' ? warning : String(warning.message || warning.type || 'Planner warning requires review'),
      severity: 'blocking',
      canAcceptRisk: true,
      warningIndex: index,
    });
  });
  view.groups.forEach((group) => {
    if (!stopGroupIds.has(group.id)) return;
    (group.warnings || []).forEach((warning, index) => {
      blockers.push({
        code: 'ROUTE_GROUP_WARNING',
        message: `${group.label || 'Route'}: ${typeof warning === 'string' ? warning : String(warning.message || warning.type || 'Route warning requires review')}`,
        severity: 'blocking',
        canAcceptRisk: true,
        groupId: group.id,
        warningIndex: index,
      });
    });
  });
  view.stops.forEach((stop) => {
    const job = findPreviewJob(stop.jobId);
    if (!job) return;
    const readiness = evaluateJobRoutingReadiness({
      deliveryAddress: job.deliveryAddress,
      timeWindowStart: job.timeWindowStart,
      timeWindowEnd: job.timeWindowEnd,
      estimatedDuration: job.estimatedDuration,
      weight: job.weight,
      volume: job.volume,
      quantity: job.quantity,
      routingRequirements: job.routingRequirements,
    });
    if (readiness.status === 'routable') return;
    blockers.push({
      code:
        readiness.status === 'missing_data'
          ? 'JOB_MISSING_DATA'
          : readiness.status === 'capacity_risk'
            ? 'JOB_CAPACITY_RISK'
            : readiness.status === 'appointment_risk'
              ? 'JOB_APPOINTMENT_RISK'
              : 'JOB_ACCESS_RISK',
      message: `${job.customerName || job.id}: ${readiness.summary}`,
      severity: 'blocking',
      canAcceptRisk: readiness.status !== 'missing_data',
      jobId: job.id,
    });
  });
  view.unassignedJobs.forEach((job) => {
    blockers.push({
      code: 'UNASSIGNED_JOB',
      message: `${job.customerName || job.id} is not assigned to the route plan.`,
      severity: 'blocking',
      canAcceptRisk: false,
      jobId: job.id,
    });
  });

  const blockersWithDecisions = withPreviewPublishDecisions(routePlanId, blockers);
  const blockingBlockers = blockersWithDecisions.filter((blocker) => !blocker.acceptedDecision);
  return {
    ok: true,
    routePlanId,
    ready: blockingBlockers.length === 0,
    blockers: blockersWithDecisions,
    blockingBlockers,
    decisions: getPreviewPublishDecisions(routePlanId),
    summary: {
      blockerCount: blockersWithDecisions.length,
      blockingCount: blockingBlockers.length,
      acceptedRiskCount: blockersWithDecisions.filter((blocker) => blocker.acceptedDecision).length,
    },
  };
};

const unverifiedReadiness = () => new Error('Publish readiness could not be verified. Refresh the route day and retry.');

const isPublishBlocker = (value: unknown): value is PlannerPublishBlocker =>
  isRecord(value) && typeof value.code === 'string' && typeof value.message === 'string' &&
  value.severity === 'blocking' && typeof value.canAcceptRisk === 'boolean';

const normalizePublishReadiness = (value: unknown, routePlanId: string): PlannerPublishReadiness => {
  const data = unwrapApiData<unknown>(value);
  const record = isRecord(data) ? data : {};
  // ApiResponseInterceptor places the first array (all blockers) in items,
  // leaving subsequent arrays, including blockingBlockers, named.
  const blockers = record.blockers ?? record.items;
  const { blockingBlockers, decisions, summary, ready } = record;
  if (!routePlanId || record.routePlanId !== routePlanId || record.ok !== true || typeof ready !== 'boolean' ||
      !Array.isArray(blockers) || !blockers.every(isPublishBlocker) ||
      !Array.isArray(blockingBlockers) || !blockingBlockers.every(isPublishBlocker) ||
      !Array.isArray(decisions) || !isRecord(summary) || summary.blockerCount !== blockers.length ||
      summary.blockingCount !== blockingBlockers.length ||
      summary.acceptedRiskCount !== blockers.filter(b => b.acceptedDecision).length ||
      blockers.length !== blockingBlockers.length + summary.acceptedRiskCount ||
      ready !== (blockingBlockers.length === 0)) throw unverifiedReadiness();
  return {
    ok: true, routePlanId, ready, blockers, blockingBlockers,
    decisions: decisions as PlannerPublishDecision[],
    summary: { blockerCount: blockers.length, blockingCount: blockingBlockers.length, acceptedRiskCount: summary.acceptedRiskCount },
  };
};

/** A failed React Query refetch may still contain yesterday's successful data. */
export const freshlyCheckedPublishReadiness = (
  routePlanId: string,
  result: { isError: boolean; data?: PlannerPublishReadiness },
): PlannerPublishReadiness => {
  if (result.isError || !result.data?.ok || result.data.routePlanId !== routePlanId) throw unverifiedReadiness();
  return result.data;
};

export const getPlanner = async (
  serviceDate: string,
): Promise<PlannerViewResponse> => {
  if (isPreview()) {
    previewPlannerServiceDate = serviceDate || previewPlannerServiceDate;
    return buildPreviewPlannerView();
  }
  const response = await apiFetch(
    `/api/planner?serviceDate=${encodeURIComponent(serviceDate)}`,
  );
  return normalizePlannerView(await response.json());
};

export const generateDraftRoutePlan = async (payload: {
  serviceDate: string;
  depotId?: string;
  objective?: OptimizationObjective | string;
  jobIds?: string[];
  vehicleIds?: string[];
}): Promise<PlannerMutationResult> => {
  if (isPreview()) {
    generatePreviewDraft(payload);
    return createPreviewResponse();
  }
  const response = await apiFetch('/api/route-plans/generate-draft', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return normalizePlannerView(await response.json());
};

export const getRoutePlan = async (
  routePlanId: string,
): Promise<PlannerMutationResult> => {
  if (isPreview()) {
    return createPreviewResponse();
  }
  const response = await apiFetch(`/api/route-plans/${routePlanId}`);
  return normalizePlannerView(await response.json());
};

export const reoptimizeRoutePlan = async (routePlanId: string) => {
  if (isPreview()) {
    generatePreviewDraft({
      serviceDate: previewPlannerServiceDate,
      objective: previewPlannerObjective,
      jobIds: previewState.routes.flatMap((route) => route.jobIds),
      vehicleIds: previewState.routes
        .map((route) => route.vehicleId)
        .filter((value): value is string => Boolean(value)),
    });
    return createPreviewResponse();
  }
  return apiFetch(`/api/route-plans/${routePlanId}/reoptimize`, {
    method: 'POST',
  }).then(async (response) => normalizePlannerView(await response.json()));
};

export const updateRoutePlanGroup = async (
  routePlanId: string,
  groupId: string,
  payload: { driverId?: string; vehicleId?: string },
) => {
  if (isPreview()) {
    const route = previewState.routes.find((item) => item.id === groupId);
    if (!route) {
      throw new Error(`Preview route group not found: ${groupId}`);
    }
    const nextRoute = {
      ...route,
      driverId: payload.driverId !== undefined ? payload.driverId || null : route.driverId,
      vehicleId: payload.vehicleId !== undefined
        ? payload.vehicleId || route.vehicleId || ''
        : route.vehicleId,
    };
    assertPreviewRouteConstraints(nextRoute, route.jobIds);
    route.driverId = nextRoute.driverId;
    route.vehicleId = nextRoute.vehicleId;
    syncPreviewAssignments();
    return createPreviewResponse();
  }
  return apiFetch(`/api/route-plans/${routePlanId}/groups/${groupId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  }).then(async (response) => normalizePlannerView(await response.json()));
};

export const insertJobIntoRoutePlan = async (
  routePlanId: string,
  groupId: string,
  payload: { jobId: string; targetSequence?: number },
) => {
  if (isPreview()) {
    const route = previewState.routes.find((item) => item.id === groupId);
    if (!route) {
      throw new Error(`Preview route group not found: ${groupId}`);
    }
    const job = findPreviewJob(payload.jobId);
    if (!job) {
      throw new Error(`Preview job not found: ${payload.jobId}`);
    }
    if (previewState.routes.some((item) => item.jobIds.includes(job.id))) {
      throw new Error('This job is already included in the route plan.');
    }
    const requestedIndex = Math.min(
      Math.max(0, (payload.targetSequence || route.jobIds.length + 1) - 1),
      route.jobIds.length,
    );
    const position = job.routingRequirements?.sequence?.position;
    const existingLastIndex = route.jobIds.findIndex(
      (jobId) => findPreviewJob(jobId)?.routingRequirements?.sequence?.position === 'last',
    );
    const targetIndex = position === 'first'
      ? 0
      : position === 'last'
        ? route.jobIds.length
        : existingLastIndex >= 0
          ? Math.min(requestedIndex, existingLastIndex)
          : requestedIndex;
    const nextJobIds = [...route.jobIds];
    nextJobIds.splice(targetIndex, 0, job.id);
    assertPreviewRouteConstraints(route, nextJobIds);
    route.jobIds = nextJobIds;
    syncPreviewAssignments();
    return createPreviewResponse();
  }
  return apiFetch(
    `/api/route-plans/${routePlanId}/groups/${groupId}/insert-job`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  ).then(async (response) => normalizePlannerView(await response.json()));
};

export const buildPreviewDriverFamiliarityResponse = (
  routePlanId: string,
  context: PreviewDriverFamiliarityContext,
): DriverFamiliarityResponse => {
  const driverIds = Array.from(new Set(context.driverIds.filter(Boolean)));
  const minimumCompletedRoutes = 2;
  const minimumServicedStops = 5;
  const completedRouteCount = Math.max(8, context.groups.length * 3);
  const servicedLocatedStopCount = Math.max(32, context.stops.length * 4);

  return {
    ok: true,
    source: 'preview_sample',
    routePlanId,
    serviceDate: context.serviceDate,
    lookbackDays: 365,
    radiusKm: 2,
    thresholds: { minimumCompletedRoutes, minimumServicedStops },
    history: {
      completedRouteCount,
      servicedLocatedStopCount,
      routeLimitReached: false,
    },
    recommendations: context.groups.map((group, groupIndex) => {
      const locatedStopCount = context.stops.filter(
        (stop) => stop.routePlanGroupId === group.id,
      ).length;
      const recommendedDriverId = locatedStopCount && driverIds.length
        ? driverIds[(groupIndex + 1) % driverIds.length]
        : null;

      return {
        groupId: group.id,
        locatedStopCount,
        status: !locatedStopCount
          ? 'insufficient_route_locations'
          : recommendedDriverId
            ? 'supported'
            : 'insufficient_driver_history',
        recommendedDriverId,
        candidates: driverIds.map((driverId, driverIndex) => {
          const isRecommended = driverId === recommendedDriverId;
          const historicalRouteCount = isRecommended ? 8 : 4;
          const historicalStopCount = isRecommended ? 42 : 18;
          const eligible =
            historicalRouteCount >= minimumCompletedRoutes &&
            historicalStopCount >= minimumServicedStops;
          return {
            driverId,
            eligible,
            bars: isRecommended ? 3 : driverIndex % 2 === 0 ? 2 : 1,
            coveragePercent: isRecommended ? 82 : driverIndex % 2 === 0 ? 48 : 24,
            familiarStopCount: Math.min(
              locatedStopCount,
              isRecommended ? Math.max(1, Math.round(locatedStopCount * 0.82)) : Math.max(1, Math.round(locatedStopCount * 0.4)),
            ),
            targetStopCount: locatedStopCount,
            nearbyHistoricalVisitCount: isRecommended ? 17 : 7,
            historicalRouteCount,
            historicalStopCount,
            latestCompletedAt: '2026-06-01T18:00:00.000Z',
          } satisfies DriverFamiliarityCandidate;
        }),
      } satisfies RouteDriverFamiliarity;
    }),
  };
};

export const getRoutePlanDriverFamiliarity = async (
  routePlanId: string,
  previewContext?: PreviewDriverFamiliarityContext,
): Promise<DriverFamiliarityResponse> => {
  if (isPreview()) {
    const view = buildPreviewPlannerView();
    return buildPreviewDriverFamiliarityResponse(
      routePlanId,
      previewContext || {
        serviceDate: previewPlannerServiceDate,
        groups: view.groups,
        stops: view.stops,
        driverIds: previewState.drivers.map((driver) => driver.id),
      },
    );
  }
  const response = await apiFetch(`/api/route-plans/${routePlanId}/driver-familiarity`);
  const data = unwrapApiData<DriverFamiliarityResponse & { items?: unknown }>(await response.json());
  const recommendations = data?.recommendations ?? data?.items;
  if (!data?.ok || data.routePlanId !== routePlanId || data.source !== 'completed_route_history' ||
      !isRecord(data.history) || !isRecord(data.thresholds) || !Array.isArray(recommendations) ||
      !recommendations.every(row => isRecord(row) && typeof row.groupId === 'string' && Array.isArray(row.candidates))) {
    throw new Error('Driver familiarity could not be verified. Refresh the route day and retry.');
  }
  return { ...data, recommendations };
};

export const updateRoutePlanStop = async (
  routePlanId: string,
  stopId: string,
  payload: {
    targetGroupId?: string;
    targetSequence?: number;
    isLocked?: boolean;
  },
) => {
  if (isPreview()) {
    const { routeId, jobId } = parsePreviewStop(stopId);
    const nextGroupId = payload.targetGroupId || routeId;
    const nextSequence = payload.targetSequence || 1;
    if (payload.isLocked !== undefined) {
      previewPlannerLocks.set(buildPreviewStopId(routeId, jobId), payload.isLocked);
      if (routeId !== nextGroupId) {
        previewPlannerLocks.set(
          buildPreviewStopId(nextGroupId, jobId),
          payload.isLocked,
        );
      }
    }
    if (routeId !== nextGroupId || payload.targetSequence !== undefined) {
      movePreviewJobBetweenRoutes(routeId, nextGroupId, jobId, nextSequence);
    }
    return createPreviewResponse();
  }
  return apiFetch(`/api/route-plans/${routePlanId}/stops/${stopId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  }).then(async (response) => normalizePlannerView(await response.json()));
};

export const batchMoveRoutePlanStops = async (
  routePlanId: string,
  payload: {
    stopIds: string[];
    targetGroupId: string;
    targetSequence?: number;
  },
) => {
  if (isPreview()) {
    const targetRoute = previewState.routes.find(
      (route) => route.id === payload.targetGroupId,
    );
    if (!targetRoute) {
      throw new Error(`Preview route group not found: ${payload.targetGroupId}`);
    }
    const selectedJobs = Array.from(
      new Set(payload.stopIds.map((stopId) => parsePreviewStop(stopId).jobId)),
    );
    const orderedSelectedJobs = [...selectedJobs].sort((left, right) => {
      const rank = (jobId: string) => {
        const position = findPreviewJob(jobId)?.routingRequirements?.sequence?.position;
        return position === 'first' ? -1 : position === 'last' ? 1 : 0;
      };
      return rank(left) - rank(right);
    });
    selectedJobs.forEach((jobId) => {
      const sourceRoutes = previewState.routes.filter((route) =>
        route.jobIds.includes(jobId),
      );
      if (sourceRoutes.length !== 1) {
        throw new Error('A selected preview job is no longer assigned to one route.');
      }
      const sourceRoute = sourceRoutes[0];
      if (previewPlannerLocks.get(buildPreviewStopId(sourceRoute.id, jobId))) {
        throw new Error('Protected stops cannot be batch moved. Unlock them first.');
      }
    });
    const nextJobsByRouteId = new Map(
      previewState.routes.map((route) => [
        route.id,
        route.jobIds.filter((jobId) => !selectedJobs.includes(jobId)),
      ]),
    );
    const nextTargetJobIds = nextJobsByRouteId.get(targetRoute.id) || [];
    const requestedTargetIndex = Math.min(
      Math.max(0, (payload.targetSequence || nextTargetJobIds.length + 1) - 1),
      nextTargetJobIds.length,
    );
    const existingLastIndex = nextTargetJobIds.findIndex(
      (jobId) => findPreviewJob(jobId)?.routingRequirements?.sequence?.position === 'last',
    );
    const movingHasFirst = orderedSelectedJobs.some(
      (jobId) => findPreviewJob(jobId)?.routingRequirements?.sequence?.position === 'first',
    );
    const movingHasLast = orderedSelectedJobs.some(
      (jobId) => findPreviewJob(jobId)?.routingRequirements?.sequence?.position === 'last',
    );
    const targetIndex = movingHasFirst
      ? 0
      : movingHasLast
        ? nextTargetJobIds.length
        : existingLastIndex >= 0
          ? Math.min(requestedTargetIndex, existingLastIndex)
          : requestedTargetIndex;
    nextTargetJobIds.splice(targetIndex, 0, ...orderedSelectedJobs);
    nextJobsByRouteId.set(targetRoute.id, nextTargetJobIds);
    previewState.routes.forEach((route) => {
      assertPreviewRouteConstraints(route, nextJobsByRouteId.get(route.id) || []);
    });
    previewState.routes.forEach((route) => {
      route.jobIds = nextJobsByRouteId.get(route.id) || [];
    });
    syncPreviewAssignments();
    return createPreviewResponse();
  }
  return apiFetch(`/api/route-plans/${routePlanId}/stops/batch-move`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }).then(async (response) => normalizePlannerView(await response.json()));
};

export const publishRoutePlan = async (routePlanId: string) => {
  if (isPreview()) {
    const readiness = buildPreviewPublishReadiness();
    if (!readiness.ready) {
      throw new Error('Route plan is not ready to publish.');
    }
    previewState.routes.forEach((route) => {
      route.status = 'assigned';
      route.workflowStatus = 'ready_for_dispatch';
    });
    syncPreviewAssignments();
    return {
      ok: true,
      routePlan: buildPreviewPlannerView().plan,
      routeRuns: previewState.routes,
    } satisfies PublishRoutePlanResult;
  }
  return apiFetch(`/api/route-plans/${routePlanId}/publish`, {
    method: 'POST',
  }).then(async (response) => {
    const data = unwrapApiData<unknown>(await response.json());
    return isRecord(data)
      ? {
          ok: typeof data.ok === 'boolean' ? data.ok : undefined,
          routePlan: (data.routePlan as PlannerRoutePlan | null | undefined) ?? null,
          routeRuns: Array.isArray(data.routeRuns)
            ? data.routeRuns
            : Array.isArray(data.items)
              ? data.items
              : [],
        }
      : ({ routePlan: null, routeRuns: [] } satisfies PublishRoutePlanResult);
  });
};

export const getRoutePlanPublishReadiness = async (
  routePlanId: string,
): Promise<PlannerPublishReadiness> => {
  if (isPreview()) {
    return buildPreviewPublishReadiness();
  }
  const response = await apiFetch(`/api/route-plans/${routePlanId}/publish-readiness`);
  return normalizePublishReadiness(await response.json(), routePlanId);
};

export const acceptRoutePlanPublishRisk = async (
  routePlanId: string,
  payload: {
    blockerCode: string;
    reason: string;
    jobId?: string;
    groupId?: string;
    warningIndex?: number;
  },
): Promise<PlannerPublishReadiness> => {
  if (isPreview()) {
    const decision: PlannerPublishDecision = {
      id: `decision-preview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      decision: 'accepted_risk',
      blockerCode: payload.blockerCode,
      reason: payload.reason,
      actorId: 'preview-user',
      jobId: payload.jobId || null,
      groupId: payload.groupId || null,
      warningIndex: payload.warningIndex ?? null,
      createdAt: new Date().toISOString(),
    };
    previewPublishDecisions.set(routePlanId, [
      ...getPreviewPublishDecisions(routePlanId).filter(
        (item) =>
          !(
            item.blockerCode === decision.blockerCode &&
            (decision.jobId ? item.jobId === decision.jobId : true) &&
            (decision.groupId ? item.groupId === decision.groupId : true) &&
            (decision.warningIndex !== null ? item.warningIndex === decision.warningIndex : true)
          ),
      ),
      decision,
    ]);
    return buildPreviewPublishReadiness();
  }
  const response = await apiFetch(
    `/api/route-plans/${routePlanId}/publish-decisions/accept-risk`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  return normalizePublishReadiness(await response.json(), routePlanId);
};

export const usePlannerQuery = (serviceDate: string) =>
  useQuery({
    queryKey: queryKeys.planner(serviceDate),
    queryFn: () => getPlanner(serviceDate),
    enabled: Boolean(serviceDate),
  });

export const useRoutePlanPublishReadinessQuery = (
  routePlanId?: string | null,
) =>
  useQuery({
    queryKey: queryKeys.plannerPublishReadiness(routePlanId || 'none'),
    queryFn: () => getRoutePlanPublishReadiness(routePlanId || ''),
    enabled: Boolean(routePlanId),
  });

export const useRoutePlanDriverFamiliarityQuery = (
  routePlanId?: string | null,
  routeShapeKey = '',
  previewContext?: PreviewDriverFamiliarityContext,
) =>
  useQuery({
    queryKey: queryKeys.plannerDriverFamiliarity(routePlanId || 'none', routeShapeKey),
    queryFn: () => getRoutePlanDriverFamiliarity(routePlanId || '', previewContext),
    enabled: Boolean(routePlanId),
  });

export const useGenerateDraftRoutePlanMutation = (serviceDate: string) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: generateDraftRoutePlan,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.planner(serviceDate),
      });
    },
  });
};

export const usePlannerMutationInvalidation = (serviceDate: string) => {
  const queryClient = useQueryClient();
  return async () => {
    await queryClient.invalidateQueries({
      queryKey: queryKeys.planner(serviceDate),
    });
  };
};
