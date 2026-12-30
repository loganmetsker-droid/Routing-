import { isApiListData, unwrapApiData } from '@shared/contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from './api.session';
import {
  type AnalyticsOverviewRecord,
  isRecord,
} from './api.types';
import { buildPreviewTrackingSnapshot, isPreview, previewState } from './api.preview';
import { queryKeys } from './queryKeys';

const normalizeBreakdown = (value: unknown) =>
  Array.isArray(value)
    ? value
        .map((item) => {
          const record = isRecord(item) ? item : {};
          return {
            status:
              typeof record.status === 'string' ? record.status : 'unknown',
            count:
              typeof record.count === 'number'
                ? record.count
                : Number(record.count || 0),
          };
        })
        .filter((item) => Number.isFinite(item.count))
    : [];

const defaultOverview = (): AnalyticsOverviewRecord => ({
  generatedAt: new Date().toISOString(),
  serviceLevel: {
    timedStops: null,
    proofScopeStops: null,
    onTimeRate: null,
    proofCaptureRate: null,
    exceptionRate: null,
    completedRouteRunsLast7Days: 0,
  },
  operations: {
    totalRouteRuns: 0,
    activeRouteRuns: 0,
    plannedRouteRuns: 0,
    averageRouteDistanceKm: 0,
    averageRouteDurationMinutes: 0,
  },
  fleet: {
    totalVehicles: 0,
    activeVehicles: 0,
    vehiclesReportingRecently: 0,
    totalDrivers: 0,
    activeDrivers: 0,
  },
  workload: {
    totalStops: 0,
    servicedStops: 0,
    openExceptions: 0,
  },
  routeStatusBreakdown: [],
  exceptionStatusBreakdown: [],
});

const getPreviewAnalyticsOverview = (): AnalyticsOverviewRecord => {
  const totalRoutes = previewState.routes.length;
  const totalStops = previewState.routes.reduce(
    (sum, route) => sum + (route.optimizedStops?.length || 0),
    0,
  );
  const servicedStops = previewState.routes
    .filter((route) => String(route.status).toLowerCase() === 'completed')
    .reduce((sum, route) => sum + (route.optimizedStops?.length || 0), 0);
  const openExceptionRoutes = previewState.routes.filter((route) =>
    Array.isArray(route.planningWarnings) && route.planningWarnings.length > 0,
  ).length;
  const activeRoutes = previewState.routes.filter((route) =>
    ['assigned', 'in_progress'].includes(String(route.status).toLowerCase()),
  ).length;
  const plannedRoutes = previewState.routes.filter(
    (route) => String(route.status).toLowerCase() === 'planned',
  ).length;
  const averageRouteDistanceKm =
    totalRoutes > 0
      ? Number(
          (
            previewState.routes.reduce(
              (sum, route) => sum + Number(route.totalDistanceKm || 0),
              0,
            ) / totalRoutes
          ).toFixed(1),
        )
      : 0;
  const averageRouteDurationMinutes =
    totalRoutes > 0
      ? Number(
          (
            previewState.routes.reduce(
              (sum, route) => sum + Number(route.totalDurationMinutes || 0),
              0,
            ) / totalRoutes
          ).toFixed(1),
        )
      : 0;

  const tracking = buildPreviewTrackingSnapshot();

  return {
    generatedAt: new Date().toISOString(),
    serviceLevel: {
      // Route completion alone is not evidence of arrival time or proof.
      timedStops: null,
      proofScopeStops: null,
      onTimeRate: null,
      proofCaptureRate: null,
      exceptionRate: totalRoutes ? Number(((openExceptionRoutes / totalRoutes) * 100).toFixed(1)) : null,
      completedRouteRunsLast7Days: previewState.routes.filter(
        (route) => String(route.status).toLowerCase() === 'completed',
      ).length,
    },
    operations: {
      totalRouteRuns: totalRoutes,
      activeRouteRuns: activeRoutes,
      plannedRouteRuns: plannedRoutes,
      averageRouteDistanceKm,
      averageRouteDurationMinutes,
    },
    fleet: {
      totalVehicles: previewState.vehicles.length,
      activeVehicles: previewState.vehicles.filter((vehicle) =>
        ['available', 'in_use', 'active'].includes(String(vehicle.status).toLowerCase()),
      ).length,
      vehiclesReportingRecently: tracking.count,
      totalDrivers: previewState.drivers.length,
      activeDrivers: previewState.drivers.filter((driver) =>
        ['active', 'on_duty', 'on_route'].includes(String(driver.status).toLowerCase()),
      ).length,
    },
    workload: {
      totalStops,
      servicedStops,
      openExceptions: openExceptionRoutes,
    },
    routeStatusBreakdown: ['planned', 'assigned', 'in_progress', 'completed'].map(
      (status) => ({
        status,
        count: previewState.routes.filter(
          (route) => String(route.status).toLowerCase() === status,
        ).length,
      }),
    ),
    exceptionStatusBreakdown: [
      {
        status: 'OPEN',
        count: previewState.routes.filter(
          (route) => (route.planningWarnings?.length || 0) > 0,
        ).length,
      },
      { status: 'RESOLVED', count: 0 },
    ],
  };
};

function sampleSize(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function measuredRate(rate: unknown, count: number | null) {
  return count && typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 ? rate : null;
}

export const normalizeOverview = (value: unknown): AnalyticsOverviewRecord => {
  const record = isRecord(value) ? value : {};
  const serviceLevel = isRecord(record.serviceLevel) ? record.serviceLevel : {};
  const operations = isRecord(record.operations) ? record.operations : {};
  const fleet = isRecord(record.fleet) ? record.fleet : {};
  const workload = isRecord(record.workload) ? record.workload : {};
  const fallback = defaultOverview();
  const timedStops = sampleSize(serviceLevel.timedStops);
  const proofScopeStops = sampleSize(serviceLevel.proofScopeStops);
  // The HTTP interceptor lifts the first array into items. Only use it for
  // routes when the separate exception series is accounted for.
  const routeStatuses = !('routeStatusBreakdown' in record)
    && Array.isArray(record.exceptionStatusBreakdown) && isApiListData(record)
    ? record.items
    : record.routeStatusBreakdown;

  return {
    generatedAt:
      typeof record.generatedAt === 'string'
        ? record.generatedAt
        : fallback.generatedAt,
    serviceLevel: {
      timedStops,
      proofScopeStops,
      onTimeRate: measuredRate(serviceLevel.onTimeRate, timedStops),
      proofCaptureRate: measuredRate(serviceLevel.proofCaptureRate, proofScopeStops),
      exceptionRate: measuredRate(serviceLevel.exceptionRate, sampleSize(operations.totalRouteRuns)),
      completedRouteRunsLast7Days:
        typeof serviceLevel.completedRouteRunsLast7Days === 'number'
          ? serviceLevel.completedRouteRunsLast7Days
          : Number(serviceLevel.completedRouteRunsLast7Days || 0),
    },
    operations: {
      totalRouteRuns:
        typeof operations.totalRouteRuns === 'number'
          ? operations.totalRouteRuns
          : Number(operations.totalRouteRuns || 0),
      activeRouteRuns:
        typeof operations.activeRouteRuns === 'number'
          ? operations.activeRouteRuns
          : Number(operations.activeRouteRuns || 0),
      plannedRouteRuns:
        typeof operations.plannedRouteRuns === 'number'
          ? operations.plannedRouteRuns
          : Number(operations.plannedRouteRuns || 0),
      averageRouteDistanceKm:
        typeof operations.averageRouteDistanceKm === 'number'
          ? operations.averageRouteDistanceKm
          : Number(operations.averageRouteDistanceKm || 0),
      averageRouteDurationMinutes:
        typeof operations.averageRouteDurationMinutes === 'number'
          ? operations.averageRouteDurationMinutes
          : Number(operations.averageRouteDurationMinutes || 0),
    },
    fleet: {
      totalVehicles:
        typeof fleet.totalVehicles === 'number'
          ? fleet.totalVehicles
          : Number(fleet.totalVehicles || 0),
      activeVehicles:
        typeof fleet.activeVehicles === 'number'
          ? fleet.activeVehicles
          : Number(fleet.activeVehicles || 0),
      vehiclesReportingRecently:
        typeof fleet.vehiclesReportingRecently === 'number'
          ? fleet.vehiclesReportingRecently
          : Number(fleet.vehiclesReportingRecently || 0),
      totalDrivers:
        typeof fleet.totalDrivers === 'number'
          ? fleet.totalDrivers
          : Number(fleet.totalDrivers || 0),
      activeDrivers:
        typeof fleet.activeDrivers === 'number'
          ? fleet.activeDrivers
          : Number(fleet.activeDrivers || 0),
    },
    workload: {
      totalStops:
        typeof workload.totalStops === 'number'
          ? workload.totalStops
          : Number(workload.totalStops || 0),
      servicedStops:
        typeof workload.servicedStops === 'number'
          ? workload.servicedStops
          : Number(workload.servicedStops || 0),
      openExceptions:
        typeof workload.openExceptions === 'number'
          ? workload.openExceptions
          : Number(workload.openExceptions || 0),
    },
    routeStatusBreakdown: normalizeBreakdown(routeStatuses),
    exceptionStatusBreakdown: normalizeBreakdown(record.exceptionStatusBreakdown),
  };
};

export const getAnalyticsOverview = async (): Promise<AnalyticsOverviewRecord> => {
  if (isPreview()) {
    return getPreviewAnalyticsOverview();
  }

  const response = await apiFetch('/api/metrics/overview');
  const data = unwrapApiData<unknown>(await response.json());
  return normalizeOverview(data);
};

export const useAnalyticsOverviewQuery = () =>
  useQuery({
    queryKey: queryKeys.analyticsOverview,
    queryFn: getAnalyticsOverview,
  });
