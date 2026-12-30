import { useVisibleReceipts } from '../features/dispatch/useVisibleReceipts';
import { useEffect, useMemo, useState } from 'react';
import { Link as RouterLink } from '../router';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Menu,
  MenuItem,
  Snackbar,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import {
  ChevronRightOutlined,
  ExpandMoreOutlined,
  FilterAltOutlined,
  LocationOnOutlined,
  MoreHorizOutlined,
  PauseCircleOutlineOutlined,
  SendOutlined,
  SwapHorizOutlined,
} from '@mui/icons-material';
import { alpha, useTheme } from '@mui/material/styles';
import MultiRouteMap from '../components/maps/MultiRouteMap';
import FleetMapLink from './fleet-map/FleetMapLink';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '../services/queryKeys';
import { getTrackingLocations } from '../services/trackingApi';
import { fleetMapSnapshot } from './fleet-map/fleetMapSnapshot';
import { usePublishDeskSelection } from './fleet-map/monitorSession';
import { runDispatchBatch } from './dispatchBatch';
import { isAccessDeniedError } from '../services/apiClient';
import { StatusPill as BaseStatusPill, type StatusPillTone } from '../components/StatusPill';
import { SurfacePanel } from '../components/SurfacePanel';
import LoadingState from '../components/ui/LoadingState';
import './dispatch-board.css';
import {
  type CreateExceptionPayload,
  type DispatchExceptionRecord,
  type RouteRunRecord,
  type RouteRunStopRecord,
  getRouteRunsErrorMessage,
  useCreateExceptionMutation,
  useCreateRouteRunMessageMutation,
  useDispatchBoardQuery,
  useDispatchRouteRunMutation,
  useReassignRouteRunMutation,
  useRouteRunMessagesQuery,
} from '../features/dispatch/api/routeRunsApi';
import {
  buildRouteDispatchReadiness,
  buildRouteExecutionSummary,
  getRouteDispatchState,
  resolveDriverVehicleAssignment,
  type RouteExecutionHealth,
  type RouteExecutionSummary,
} from '../features/dispatch/utils/dispatchExecution';
import { buildDispatchMapRoutes } from '../features/dispatch/utils/opsMapData';
import { useRoutesQuery } from '../services/dispatchApi';
import type { JobRecord } from '../services/api.types';
import { useDriversQuery, useVehiclesQuery } from '../services/fleetApi';
import { useJobsQuery } from '../services/jobsApi';
import { useCurrentOrganizationQuery } from '../services/organizationsApi';
import { resolvePodTimezone } from './podPresentation';
import { trovanColors } from '../theme/designTokens';

type DispatchLaneStop = RouteRunStopRecord & { job?: JobRecord };
type DispatchRouteLane = {
  route: RouteRunRecord;
  stops: DispatchLaneStop[];
  exceptions: DispatchExceptionRecord[];
  execution: RouteExecutionSummary;
};

type ExecutionFilter =
  | 'all'
  | 'attention'
  | 'delayed'
  | 'at_risk'
  | 'on_plan'
  | 'awaiting';

type ExceptionFormState = {
  code: string;
  message: string;
};

type NoticeState = {
  severity: 'success' | 'info' | 'warning' | 'error';
  message: string;
};

const emptyExceptionForm: ExceptionFormState = {
  code: '',
  message: '',
};

const kmToMiles = 0.621371;

const asCoordinateNumber = (value: unknown) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const coordinateFromRecord = (value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const lat = asCoordinateNumber(record.lat ?? record.latitude);
  const lng = asCoordinateNumber(record.lng ?? record.longitude);
  return lat == null || lng == null ? null : { lat, lng };
};

const milesBetween = (
  left?: { lat: number; lng: number } | null,
  right?: { lat: number; lng: number } | null,
) => {
  if (!left || !right) return null;
  const earthRadiusMiles = 3958.8;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const latDelta = toRadians(right.lat - left.lat);
  const lngDelta = toRadians(right.lng - left.lng);
  const startLat = toRadians(left.lat);
  const endLat = toRadians(right.lat);
  const a =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos(startLat) * Math.cos(endLat) * Math.sin(lngDelta / 2) ** 2;
  return earthRadiusMiles * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

function statusTone(status: string) {
  const normalized = String(status || '').toLowerCase();
  if (['completed', 'serviced', 'resolved'].includes(normalized)) return 'success';
  if (['failed', 'cancelled'].includes(normalized)) return 'danger';
  if (['assigned', 'ready_for_dispatch', 'in_progress', 'arrived', 'planned'].includes(normalized)) return 'success';
  if (['open', 'rescheduled'].includes(normalized)) return 'warning';
  return 'default';
}

function priorityTone(priority: string) {
  const normalized = String(priority || '').toLowerCase();
  if (['urgent', 'critical', 'high'].includes(normalized)) return 'danger';
  if (['medium', 'normal'].includes(normalized)) return 'warning';
  return 'success';
}

function isEditableRoute(status: string) {
  return ['planned', 'assigned', 'ready_for_dispatch'].includes(
    String(status || '').toLowerCase(),
  );
}

function routeLabel(route: RouteRunRecord) {
  const name = route.routeData?.routeName;
  if (typeof name === 'string' && name.trim()) return name.trim();
  const compact = route.id.replace(/^route-/i, '');
  return /^RT-/i.test(compact) ? compact : `Route ${compact}`;
}


function formatMiles(value?: number | null) {
  if (!value || !Number.isFinite(value)) return '0 mi';
  return `${value.toFixed(value >= 10 ? 0 : 1)} mi`;
}

function formatTimeWindow(job: JobRecord) {
  const start = job.timeWindow?.start || job.timeWindowStart || '';
  const end = job.timeWindow?.end || job.timeWindowEnd || '';
  if (!start && !end) return 'Window pending';
  if (start && end) return `${start} - ${end}`;
  return start || end;
}

function jobAddress(job: JobRecord) {
  return job.deliveryAddress || job.pickupAddress || 'Address pending';
}

function jobDistanceMiles(job: JobRecord) {
  return milesBetween(
    coordinateFromRecord(job.pickupLocation),
    coordinateFromRecord(job.deliveryLocation),
  );
}

function driverDisplayName(driver: { firstName?: string; lastName?: string; id: string }) {
  return [driver.firstName, driver.lastName].filter(Boolean).join(' ') || driver.id;
}

// A stop-specific incident must never borrow another stop's arrival or a route ETA.
function incidentTiming(item: DispatchExceptionRecord, lane: DispatchRouteLane) {
  const { execution, stops } = lane;
  if (item.routeRunStopId) {
    const stop = stops.find(candidate => candidate.id === item.routeRunStopId);
    if (!stop) return null;
    const planned = Date.parse(stop.plannedArrival || '');
    const arrived = Date.parse(stop.actualArrival || '');
    return {
      stop, basis: 'stop_arrival' as const, observedLabel: 'Arrived',
      plannedAt: stop.plannedArrival, observedAt: stop.actualArrival,
      varianceMinutes: Number.isFinite(planned) && Number.isFinite(arrived)
        ? Math.round((arrived - planned) / 60_000) : null,
    };
  }
  if (item.code.toUpperCase() !== 'DELAY') return null;
  const matches = stops.filter(stop =>
    stop.plannedArrival === execution.plannedAt &&
    ((execution.basis === 'stop_arrival' && stop.actualArrival === execution.observedAt) ||
     (execution.basis === 'stop_departure' && stop.actualDeparture === execution.observedAt)),
  );
  const observedLabel = {
    stop_arrival: 'Arrived', stop_departure: 'Departed', route_eta: 'Route ETA',
    start: 'Started', completion: 'Completed', overdue_start: 'Not started as of', unavailable: 'Unavailable',
  }[execution.basis];
  return { ...execution, observedLabel, stop: matches.length === 1 ? matches[0] : null };
}

function executionMatchesFilter(
  health: RouteExecutionHealth,
  filter: ExecutionFilter,
) {
  if (filter === 'all') return true;
  if (filter === 'attention') return health === 'delayed' || health === 'at_risk';
  if (filter === 'on_plan') return health === 'on_time' || health === 'ahead';
  return health === filter;
}

export default function DispatchBoardOpsPage() {
  const theme = useTheme();
  const isDark = theme.palette.mode === 'dark';
  const [savingRouteId, setSavingRouteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedDriverByRoute, setSelectedDriverByRoute] = useState<Record<string, string>>({});
  const [selectedVehicleByRoute, setSelectedVehicleByRoute] = useState<Record<string, string>>({});
  const [dispatchNoteByRoute, setDispatchNoteByRoute] = useState<Record<string, string>>({});
  const [messageDraft, setMessageDraft] = useState('');
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(returnRouteId);
  const [exceptionDialogOpen, setExceptionDialogOpen] = useState(false);
  const [exceptionForm, setExceptionForm] = useState<ExceptionFormState>(emptyExceptionForm);
  const [driverFilter, setDriverFilter] = useState('all');
  const [mapFocus, setMapFocus] = useState<string | null>(null);
  const [jobStatusFilter, setJobStatusFilter] = useState('all');
  const [executionFilter, setExecutionFilter] = useState<ExecutionFilter>('all');
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(true);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [actionsAnchor, setActionsAnchor] = useState<HTMLElement | null>(null);
  const [expandedRoute, setExpandedRoute] = useState<string | null>(returnRouteId);
  const [expandedIncident, setExpandedIncident] = useState<string | null>(null);
  const organization = useCurrentOrganizationQuery();
  const timeZone = resolvePodTimezone(organization.data?.serviceTimezone).timeZone;
  const clock = useMemo(() => new Intl.DateTimeFormat('en-US', {
    timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }), [timeZone]);
  const formatClock = (value?: string | null) =>
    value && Number.isFinite(Date.parse(value)) ? clock.format(new Date(value)) : 'Unavailable';
  const [dispatchAllDialogOpen, setDispatchAllDialogOpen] = useState(false);
  const [sendUpdatesDialogOpen, setSendUpdatesDialogOpen] = useState(false);
  const [reassignDialogOpen, setReassignDialogOpen] = useState(false);
  const [bulkUpdateDraft, setBulkUpdateDraft] = useState('Please confirm your next stop status.');
  const [notice, setNotice] = useState<NoticeState | null>(null);

  const boardQuery = useDispatchBoardQuery(autoRefreshEnabled ? 30_000 : false);
  const locationQuery = useQuery({
    queryKey: queryKeys.trackingOverview, queryFn: getTrackingLocations, retry: false,
    refetchInterval: autoRefreshEnabled ? 30_000 : false,
  });
  const routesQuery = useRoutesQuery();
  const jobsQuery = useJobsQuery();
  const driversQuery = useDriversQuery();
  const vehiclesQuery = useVehiclesQuery();
  const dispatchMutation = useDispatchRouteRunMutation();
  const reassignMutation = useReassignRouteRunMutation();
  const createExceptionMutation = useCreateExceptionMutation();
  const createMessageMutation = useCreateRouteRunMessageMutation();

  const routeRuns = boardQuery.data?.routeRuns ?? [];
  const routeRunStops = boardQuery.data?.routeRunStops ?? [];
  const exceptions = boardQuery.data?.exceptions ?? [];
  const dispatchReadinessByRoute = boardQuery.data?.dispatchReadiness ?? {};
  const routes = routesQuery.data ?? [];
  const jobs = jobsQuery.data ?? [];
  const drivers = driversQuery.data ?? [];
  const vehicles = vehiclesQuery.data ?? [];
  const sources = [
    { name: 'Dispatch board', query: boardQuery },
    { name: 'Routes', query: routesQuery },
    { name: 'Jobs', query: jobsQuery },
    { name: 'Drivers', query: driversQuery },
    { name: 'Vehicles', query: vehiclesQuery },
  ];
  const loading = sources.some(({ query }) => query.isLoading);
  const failedSources = sources.filter(({ query }) => query.isError);
  const accessDenied = failedSources.some(({ query }) => isAccessDeniedError(query.error));
  const unavailable = accessDenied || failedSources.some(({ query }) => !query.data);

  const jobById = useMemo(
    () => new Map(jobs.map((job) => [job.id, job])),
    [jobs],
  );
  const driverNameById = useMemo(
    () => Object.fromEntries(drivers.map((driver) => [driver.id, driverDisplayName(driver)])),
    [drivers],
  );
  const vehicleNameById = useMemo(
    () =>
      Object.fromEntries(
        vehicles.map((vehicle) => [
          vehicle.id,
          vehicle.licensePlate ||
            `${vehicle.make || 'Vehicle'} ${vehicle.model || ''}`.trim() ||
            vehicle.id,
        ]),
      ),
    [vehicles],
  );

  const stopsByRoute = useMemo(() => {
    return routeRunStops.reduce<Record<string, RouteRunStopRecord[]>>((acc, stop) => {
      acc[stop.routeId] = [...(acc[stop.routeId] || []), stop];
      return acc;
    }, {});
  }, [routeRunStops]);

  const orderedRouteLanes = useMemo<DispatchRouteLane[]>(() => {
    return routeRuns
      .map((route) => {
        const laneStops = (stopsByRoute[route.id] || [])
          .slice()
          .sort((left, right) => left.stopSequence - right.stopSequence)
          .map((stop) => ({
            ...stop,
            job: jobById.get(stop.jobId),
          }));
        return {
          route,
          stops: laneStops,
          exceptions: exceptions.filter((item) => item.routeId === route.id),
          execution: buildRouteExecutionSummary({
            route,
            stops: laneStops,
          }),
        };
      })
      .sort((left, right) => {
        return (
          left.execution.priorityRank - right.execution.priorityRank ||
          (right.execution.varianceMinutes ?? Number.NEGATIVE_INFINITY) -
            (left.execution.varianceMinutes ?? Number.NEGATIVE_INFINITY) ||
          left.route.id.localeCompare(right.route.id)
        );
      });
  }, [exceptions, jobById, routeRuns, stopsByRoute]);

  useEffect(() => {
    if (!selectedRouteId && orderedRouteLanes.length) {
      setSelectedRouteId(orderedRouteLanes[0].route.id);
    }
    if (
      selectedRouteId &&
      orderedRouteLanes.length &&
      !orderedRouteLanes.some((lane) => lane.route.id === selectedRouteId)
    ) {
      setSelectedRouteId(orderedRouteLanes[0]?.route.id || null);
    }
  }, [orderedRouteLanes, selectedRouteId]);

  const selectedLane =
    orderedRouteLanes.find((item) => item.route.id === selectedRouteId) ||
    orderedRouteLanes[0] ||
    null;
  // Hooks run even when the desk returns its loading or access-denied screen.
  // Only a lane in the current, usable board can drive messages or another window.
  const activeRouteId = loading || unavailable ? null : selectedLane?.route.id ?? null;
  const selectedRouteMessagesQuery = useRouteRunMessagesQuery(activeRouteId || '');
  const selectedRouteMessages = selectedRouteMessagesQuery.data?.messages || [];
  const receiptList = useVisibleReceipts(activeRouteId || '', selectedRouteMessages, 'DISPATCH');
  usePublishDeskSelection(boardQuery.isSuccess && routesQuery.isSuccess ? activeRouteId : null);

  const mapSnapshot = useMemo(() => fleetMapSnapshot(
    buildDispatchMapRoutes({ routes, jobs, drivers, vehicles }),
    locationQuery.isError ? [] : (locationQuery.data?.vehicles ?? []),
  ), [drivers, jobs, routes, vehicles, locationQuery.isError, locationQuery.data]);
  const mapRoutes = mapSnapshot.allRoutes;

  const routedJobIds = useMemo(
    () => new Set(routeRunStops.map((stop) => stop.jobId)),
    [routeRunStops],
  );

  const unassignedJobs = useMemo(() => {
    return jobs.filter((job) => {
      const record = job as JobRecord & { assignedRouteId?: string | null; routeId?: string | null };
      const hasRoute = routedJobIds.has(job.id) || Boolean(record.assignedRouteId || record.routeId);
      const status = String(job.status || '').toLowerCase();
      if (jobStatusFilter !== 'all' && status !== jobStatusFilter) return false;
      return !hasRoute && !['delivered', 'completed', 'cancelled'].includes(status);
    });
  }, [jobStatusFilter, jobs, routedJobIds]);

  const routesMatchingDispatchFilters = useMemo(() =>
    orderedRouteLanes.filter(lane => driverFilter === 'all' || lane.route.driverId === driverFilter),
  [driverFilter, orderedRouteLanes]);

  const visibleRoutes = useMemo(
    () =>
      routesMatchingDispatchFilters.filter((lane) =>
        executionMatchesFilter(lane.execution.health, executionFilter),
      ),
    [executionFilter, routesMatchingDispatchFilters],
  );

  const executionSummary = useMemo(
    () => ({
      delayed: routesMatchingDispatchFilters.filter(
        (lane) => lane.execution.health === 'delayed',
      ).length,
      atRisk: routesMatchingDispatchFilters.filter(
        (lane) => lane.execution.health === 'at_risk',
      ).length,
      onPlan: routesMatchingDispatchFilters.filter((lane) =>
        ['on_time', 'ahead'].includes(lane.execution.health),
      ).length,
      awaiting: routesMatchingDispatchFilters.filter(
        (lane) => lane.execution.health === 'awaiting',
      ).length,
    }),
    [routesMatchingDispatchFilters],
  );


  const getAssignmentPayload = (routeId: string) => {
    const lane = orderedRouteLanes.find((item) => item.route.id === routeId);
    const selectedDriverId = selectedDriverByRoute[routeId] ?? lane?.route.driverId ?? '';
    const selectedVehicleId = selectedVehicleByRoute[routeId] ?? '';
    return resolveDriverVehicleAssignment({
      selectedDriverId,
      selectedVehicleId,
      routeVehicleId: lane?.route.vehicleId || null,
      drivers,
    });
  };

  const getReadiness = (lane: DispatchRouteLane) => {
    const assignment = getAssignmentPayload(lane.route.id);
    const localReadiness = buildRouteDispatchReadiness({
      route: {
        ...lane.route,
        driverId: assignment.driverId || null,
        vehicleId: assignment.vehicleId || null,
      },
      stops: lane.stops,
      exceptions: lane.exceptions,
    });
    return dispatchReadinessByRoute[lane.route.id] &&
      !selectedDriverByRoute[lane.route.id] &&
      !selectedVehicleByRoute[lane.route.id]
      ? dispatchReadinessByRoute[lane.route.id]
      : localReadiness;
  };

  const dispatchableRouteIds = visibleRoutes
    .filter((lane) => isEditableRoute(String(lane.route.status)) && getReadiness(lane).ready)
    .map((lane) => lane.route.id);

  const handleDriverSelection = (routeId: string, driverId: string) => {
    const nextAssignment = resolveDriverVehicleAssignment({
      selectedDriverId: driverId,
      selectedVehicleId: selectedVehicleByRoute[routeId] || '',
      routeVehicleId:
        orderedRouteLanes.find((item) => item.route.id === routeId)?.route.vehicleId || null,
      drivers,
    });
    setSelectedDriverByRoute((current) => ({
      ...current,
      [routeId]: driverId,
    }));
    if (nextAssignment.vehicleId) {
      setSelectedVehicleByRoute((current) => ({
        ...current,
        [routeId]: nextAssignment.vehicleId || '',
      }));
    }
  };

  const handleRouteAction = async (routeId: string, action: 'dispatch' | 'assign', bulk = false): Promise<boolean> => {
    if (!bulk) {
      setSavingRouteId(routeId);
      setError(null);
    }
    try {
      const lane = orderedRouteLanes.find((item) => item.route.id === routeId);
      const assignment = getAssignmentPayload(routeId);
      if (action === 'dispatch') {
        if (
          assignment.driverId &&
          (assignment.driverId !== (lane?.route.driverId || '') ||
            assignment.vehicleId !== (lane?.route.vehicleId || ''))
        ) {
          await reassignMutation.mutateAsync({
            routeRunId: routeId,
            payload: {
              driverId: assignment.driverId,
              vehicleId: assignment.vehicleId,
              reason: 'dispatch board assignment',
            },
          });
        }
        await dispatchMutation.mutateAsync({
          routeRunId: routeId,
          payload: {
            note: dispatchNoteByRoute[routeId]?.trim() || undefined,
          },
        });
      } else {
        await reassignMutation.mutateAsync({
          routeRunId: routeId,
          payload: {
            driverId: assignment.driverId,
            vehicleId: assignment.vehicleId,
            reason: 'dispatch board assignment',
          },
        });
      }
      const routeName = routeLabel(lane?.route || ({ id: routeId } as RouteRunRecord));
      if (!bulk) {
        setNotice({
          severity: 'success',
          message:
            action === 'dispatch'
              ? `${routeName} sent to the assigned driver.`
              : `${routeName} assignment saved.`,
        });
      }
      return true;
    } catch (err: unknown) {
      if (!bulk) setError(getRouteRunsErrorMessage(err));
      return false;
    } finally {
      if (!bulk) setSavingRouteId(null);
    }
  };

  const handleDispatchAll = async () => {
    if (!dispatchableRouteIds.length) {
      setNotice({
        severity: 'warning',
        message: 'No routes are ready to dispatch. Assign a driver and vehicle first.',
      });
      return;
    }
    setSavingRouteId('bulk-dispatch');
    setError(null);
    try {
      const { sentCount, failedCount } = await runDispatchBatch(
        dispatchableRouteIds,
        (routeId) => handleRouteAction(routeId, 'dispatch', true),
      );
      setNotice(failedCount === 0
        ? {
            severity: 'success',
            message: `${sentCount} route${sentCount === 1 ? '' : 's'} sent to drivers.`,
          }
        : {
            severity: 'warning',
            message: `${sentCount} of ${dispatchableRouteIds.length} routes sent; ${failedCount} not sent. Review the board before retrying.`,
          });
      setDispatchAllDialogOpen(false);
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    } finally {
      setSavingRouteId(null);
    }
  };

  const handleSendBulkUpdate = async () => {
    if (!bulkUpdateDraft.trim()) {
      setNotice({ severity: 'warning', message: 'Write an update before sending.' });
      return;
    }
    const targetRoutes = visibleRoutes.length ? visibleRoutes : orderedRouteLanes;
    if (!targetRoutes.length) {
      setNotice({ severity: 'warning', message: 'No route runs are available for updates.' });
      return;
    }
    setError(null);
    try {
      for (const lane of targetRoutes) {
        await createMessageMutation.mutateAsync({
          routeRunId: lane.route.id,
          payload: { body: bulkUpdateDraft.trim() },
        });
      }
      setNotice({
        severity: 'success',
        message: `Update sent to ${targetRoutes.length} active route${targetRoutes.length === 1 ? '' : 's'}.`,
      });
      setSendUpdatesDialogOpen(false);
      setBulkUpdateDraft('Please confirm your next stop status.');
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const handleResetFilters = () => {
    setDriverFilter('all');
    setMapFocus(null);
    setJobStatusFilter('all');
    setExecutionFilter('all');
    setNotice({ severity: 'info', message: 'Dispatch filters reset.' });
  };

  const submitException = async () => {
    if (!selectedLane) return;
    const payload: CreateExceptionPayload = {
      routeId: selectedLane.route.id,
      code: exceptionForm.code.trim().toUpperCase(),
      message: exceptionForm.message.trim(),
      details: { source: 'dispatch-board' },
    };
    setError(null);
    try {
      await createExceptionMutation.mutateAsync(payload);
      setExceptionDialogOpen(false);
      setExceptionForm(emptyExceptionForm);
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  if (loading) {
    return <LoadingState label="Loading dispatch board..." minHeight="50vh" />;
  }

  const retryFailedSources = () => { void Promise.all(failedSources.map(({ query }) => query.refetch())); };
  const retryingSources = failedSources.some(({ query }) => query.isFetching);
  if (unavailable) {
    return (
      <Stack spacing={2}>
        <Typography component="h2" variant="h5">{accessDenied ? 'Dispatch access unavailable' : 'Dispatch data unavailable'}</Typography>
        <Alert severity="error">
          {accessDenied ? 'Your current session cannot access all required dispatch data.' : 'Required dispatch data could not be loaded. An unavailable source is not an empty operation.'}
          {' '}Affected sources: {failedSources.map(source => source.name).join(', ')}.
        </Alert>
        <Button disabled={retryingSources} onClick={retryFailedSources}>Retry dispatch data</Button>
      </Stack>
    );
  }

  const filterCount = [driverFilter, jobStatusFilter, executionFilter].filter(value => value !== 'all').length;
  const openExceptions = exceptions.filter((item) => item.status === 'OPEN');
  const activeDrivers = drivers.filter((driver) =>
    ['active', 'available', 'en_route', 'on_route'].includes(String(driver.status || '').toLowerCase()),
  ).length;
  const jobsInProgress = jobs.filter((job) => String(job.status || '').toLowerCase() === 'in_progress').length;
  const currentDateLabel = new Date().toLocaleDateString([], {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  const executionControls = (
      <SurfacePanel
        variant="panel"
        padding={1.1}
        data-testid="dispatch-execution-summary"
      >
        <Stack
          direction={{ xs: 'column', lg: 'row' }}
          spacing={1.1}
          alignItems={{ xs: 'stretch', lg: 'center' }}
          justifyContent="space-between"
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
              Live execution
            </Typography>
            <Typography variant="caption" color="text.secondary">
              Routes are prioritized by confirmed timestamps and route ETA. Missing telemetry is never inferred.
            </Typography>
          </Box>
          <Stack direction="row" spacing={0.65} flexWrap="wrap" useFlexGap>
            <ExecutionFilterButton
              label="All"
              count={routesMatchingDispatchFilters.length}
              active={executionFilter === 'all'}
              onClick={() => setExecutionFilter('all')}
            />
            <ExecutionFilterButton
              label="Needs attention"
              count={executionSummary.delayed + executionSummary.atRisk}
              active={executionFilter === 'attention'}
              tone="danger"
              onClick={() => setExecutionFilter('attention')}
            />
            <ExecutionFilterButton
              label="Delayed"
              count={executionSummary.delayed}
              active={executionFilter === 'delayed'}
              tone="danger"
              onClick={() => setExecutionFilter('delayed')}
            />
            <ExecutionFilterButton
              label="At risk"
              count={executionSummary.atRisk}
              active={executionFilter === 'at_risk'}
              tone="warning"
              onClick={() => setExecutionFilter('at_risk')}
            />
            <ExecutionFilterButton
              label="On plan"
              count={executionSummary.onPlan}
              active={executionFilter === 'on_plan'}
              tone="success"
              onClick={() => setExecutionFilter('on_plan')}
            />
            <ExecutionFilterButton
              label="Awaiting data"
              count={executionSummary.awaiting}
              active={executionFilter === 'awaiting'}
              onClick={() => setExecutionFilter('awaiting')}
            />
          </Stack>
        </Stack>
      </SurfacePanel>
  );

  return (
    <Box
      ref={restoreBoardPosition}
      onClickCapture={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (!(event.target instanceof Element) || !event.target.closest('a[href^="/route-runs/"]')) return;
        const board = event.currentTarget;
        const state = window.history.state;
        if (state != null && (typeof state !== 'object' || Array.isArray(state))) return;
        window.history.replaceState({
          ...state,
          dispatchPosition: {
            expanded: selectedLane?.route.id === expandedRoute ? expandedRoute : null,
            page: board.closest('[data-workspace-scroll]')?.scrollTop ?? 0,
            queue: board.querySelector('.dispatch-routes-panel')?.scrollTop ?? 0,
          },
        }, '');
      }}
      data-testid="dispatch-board-page"
      data-color-mode={isDark ? 'dark' : 'light'}
      className="dispatch-board"
      sx={{
        display: 'grid',
        gap: 1.35,
        overflowX: 'hidden',
        maxWidth: '100%',
        '& .MuiButton-root, & .MuiInputBase-root, & .MuiTypography-root': {
          letterSpacing: 0,
        },
      }}
    >
      {failedSources.length ? (
        <Alert severity="warning" action={<Button aria-label="Retry dispatch data" disabled={retryingSources} onClick={retryFailedSources}>Retry</Button>}>
          Dispatch refresh incomplete. Showing previously loaded data; statuses and assignments may be out of date.
          {failedSources.map(({ name, query }) => <Typography key={name} component="div" variant="body2">{name}: last loaded {query.dataUpdatedAt ? new Date(query.dataUpdatedAt).toLocaleString() : 'unavailable'}.</Typography>)}
        </Alert>
      ) : null}
      <SurfacePanel variant="panel" padding={0} className="dispatch-live-status" data-testid="dispatch-live-status">
        <Button
          className="dispatch-refresh"
          aria-label={`Auto-refresh ${autoRefreshEnabled ? 'on' : 'off'}`}
          aria-pressed={autoRefreshEnabled}
          title={`${autoRefreshEnabled ? 'Pause' : 'Resume'} automatic board refresh. Vehicle GPS times are separate.`}
          onClick={() => {
            setAutoRefreshEnabled(current => !current);
            setNotice({ severity: 'info', message: `Auto-refresh ${autoRefreshEnabled ? 'paused' : 'resumed'}.` });
          }}
        >
          <Box component="span" className="dispatch-refresh-indicator" sx={{
            bgcolor: failedSources.length ? 'warning.main' : autoRefreshEnabled ? 'success.main' : 'text.secondary',
          }} />
          <span>{!autoRefreshEnabled ? 'Paused' : failedSources.length ? 'Last loaded' : 'Updated'}{' '}
            <span className="dispatch-refresh-time">{boardQuery.dataUpdatedAt ? formatClock(new Date(boardQuery.dataUpdatedAt).toISOString()) : 'Unavailable'}</span>
          </span>
        </Button>
        <Box className="dispatch-metrics">
          <span role="group" aria-label={`Current dispatch date: ${currentDateLabel}`} className="dispatch-date">{currentDateLabel}</span>
          <span><span>Active drivers</span><strong>{activeDrivers} / {drivers.length}</strong></span>
          <span><span>Jobs in progress</span><strong>{jobsInProgress}</strong></span>
        </Box>
        <Box className="dispatch-controls">
          <Button
            variant="outlined" className="dispatch-filters-button"
            onClick={() => setFiltersOpen(open => !open)}
            aria-expanded={filtersOpen} aria-controls={filtersOpen ? 'dispatch-filters' : undefined}
            aria-label={filterCount ? `Filters (${filterCount} active)` : 'Filters'}
            title="Filter routes and jobs"
          >
            <FilterAltOutlined fontSize="small" /><span>Filters</span>{filterCount ? ` (${filterCount})` : ''}
          </Button>
          <Button variant="outlined" aria-label="More dispatch actions" aria-haspopup="menu"
            aria-expanded={Boolean(actionsAnchor)} aria-controls={actionsAnchor ? 'dispatch-actions' : undefined}
            title="Send updates, reassign or hold" onClick={event => setActionsAnchor(event.currentTarget)}>
            <MoreHorizOutlined />
          </Button>
          <Menu id="dispatch-actions" className="dispatch-menu" anchorEl={actionsAnchor}
            open={Boolean(actionsAnchor)} onClose={() => setActionsAnchor(null)}>
            <MenuItem disabled={!selectedLane} onClick={() => {
              setActionsAnchor(null);
              if (!selectedLane) return;
              setSelectedRouteId(selectedLane.route.id);
              setSendUpdatesDialogOpen(true);
            }}>
              <SendOutlined fontSize="small" />Send Updates
            </MenuItem>
            <MenuItem disabled={!visibleRoutes.length} onClick={() => {
              setActionsAnchor(null);
              const reassignmentLane = visibleRoutes.find(lane => !lane.route.driverId) || visibleRoutes[0];
              setSelectedRouteId(reassignmentLane.route.id);
              setReassignDialogOpen(true);
            }}>
              <SwapHorizOutlined fontSize="small" />Reassign
            </MenuItem>
            <MenuItem disabled={!selectedLane} onClick={() => {
              setActionsAnchor(null);
              if (!selectedLane) return;
              setExceptionForm({ code: 'HOLD', message: `${routeLabel(selectedLane.route)} needs dispatch hold review.` });
              setExceptionDialogOpen(true);
            }}>
              <PauseCircleOutlineOutlined fontSize="small" />Hold
            </MenuItem>
          </Menu>
          <Button variant="contained" startIcon={<SendOutlined />}
            disabled={savingRouteId === 'bulk-dispatch'} onClick={() => setDispatchAllDialogOpen(true)}>
            Dispatch All ({dispatchableRouteIds.length})
          </Button>
        </Box>
      </SurfacePanel>

      {error ? <Alert severity="error">{error}</Alert> : null}

      {filtersOpen && (
        <SurfacePanel variant="panel" padding={1.5} id="dispatch-filters">
          <Typography component="h2" variant="h6" sx={{ mb: 1.5 }}>Work filters</Typography>
          <Box className="dispatch-filter-fields">
            <TextField SelectProps={{ MenuProps: { className: "dispatch-menu" } }} select size="small" label="Route driver" value={driverFilter} onChange={(event) => setDriverFilter(event.target.value)}>
              <MenuItem value="all">All drivers</MenuItem>
              {drivers.map((driver) => (
                <MenuItem key={driver.id} value={driver.id}>
                  {driverNameById[driver.id]}
                </MenuItem>
              ))}
            </TextField>
            <TextField SelectProps={{ MenuProps: { className: "dispatch-menu" } }} select size="small" label="Job Status" value={jobStatusFilter} onChange={(event) => setJobStatusFilter(event.target.value)}>
              <MenuItem value="all">Unassigned, Ready, In Progress</MenuItem>
              <MenuItem value="pending">Pending</MenuItem>
              <MenuItem value="ready">Ready</MenuItem>
              <MenuItem value="assigned">Assigned</MenuItem>
              <MenuItem value="in_progress">In Progress</MenuItem>
            </TextField>
            <Button
              variant="text"
              onClick={handleResetFilters}
              sx={{ minHeight: 40, fontWeight: 500 }}
            >
              Reset filters
            </Button>
          </Box>
          {executionControls}
        </SurfacePanel>
      )}

      <SurfacePanel className="dispatch-desk" variant="panel" padding={0}>
        <Box component="section" className="dispatch-inbox" aria-label="Exceptions inbox">
          <Box className="dispatch-inbox-header">
            <Typography component="h2" variant="h6">Exceptions<StatusPill label={String(openExceptions.length)} tone={openExceptions.length ? 'danger' : 'success'} /></Typography>
            <Button component={RouterLink} to="/exceptions" size="small" aria-label="View all exceptions">View all</Button>
          </Box>
          {openExceptions.slice(0, 4).map(item => {
            const routeId = item.routeId;
            const lane = orderedRouteLanes.find(candidate => candidate.route.id === routeId);
            const route = mapRoutes.find(candidate => candidate.id === routeId);
            const mapped = route && (route.vehicle?.currentLocation || route.stops?.length || route.polyline?.coordinates?.length);
            const timing = lane && incidentTiming(item, lane);
            const variance = timing?.varianceMinutes;
            const expanded = expandedIncident === item.id;
            const plate = lane?.route.vehicleId;
            const label = lane ? routeLabel(lane.route) : routeId;
            const comparison = timing && variance != null && timing.plannedAt && timing.observedAt;
            const showDelay = comparison && item.code.toUpperCase() === 'DELAY' && variance > 0;
            const delayLabel = timing?.basis === 'route_eta' ? `Estimated ${variance} min late`
              : timing?.basis === 'overdue_start' ? `Start ${variance} min overdue`
              : timing?.basis === 'stop_departure' ? `Departed ${variance} min after planned arrival`
              : `${variance} min late`;
            return (
              <Box key={item.id} component="article" className="dispatch-incident">
                <Box className="dispatch-incident-summary">
                  <StatusPill tone="danger" label={showDelay ? delayLabel : item.code} />
                  {label && <Typography component="h3" variant="subtitle1" className="dispatch-route-name" title={routeId || undefined}>
                    {route?.color && <span className="dispatch-swatch" style={{ backgroundColor: route.color }} />}
                    {label}
                  </Typography>}
                  {lane && <Typography variant="body2" className="dispatch-incident-vehicle">
                    {plate ? vehicleNameById[plate] || plate : 'No vehicle assigned'}
                    {timing?.stop && timing.stop.stopSequence > 0 && ` · Stop ${timing.stop.stopSequence}`}
                  </Typography>}
                  {lane && <Button className="dispatch-incident-toggle" aria-expanded={expanded}
                    aria-label={`${expanded ? 'Hide' : 'Show'} incident details for ${label}`}
                    aria-controls={`incident-${item.id}`} onClick={() => setExpandedIncident(expanded ? null : item.id)}>
                    <ExpandMoreOutlined />
                  </Button>}
                </Box>
                <Box id={`incident-${item.id}`} className="dispatch-incident-details" data-collapsed={Boolean(lane && !expanded)}>
                  {comparison && (
                    <Box className="dispatch-incident-clock">
                      <InfoBlock label="Planned" value={formatClock(timing.plannedAt)} />
                      <InfoBlock label={timing.observedLabel} value={formatClock(timing.observedAt)} />
                    </Box>
                  )}
                  <Typography variant="body2">{item.message}</Typography>
                  {item.createdAt && <Typography variant="caption" color="text.secondary">
                    Reported {formatClock(item.createdAt)}
                  </Typography>}
                </Box>
                {routeId && <Stack direction="row" flexWrap="wrap" useFlexGap gap={1} alignItems="center">
                  {mapped && <Button variant="outlined" startIcon={<LocationOnOutlined />} aria-label="Locate route on map"
                    onClick={() => { setSelectedRouteId(routeId); setMapFocus(routeId); }}>
                    Locate on map
                  </Button>}
                  {lane && <Button component={RouterLink} to={`/route-runs/${routeId}`}>View route</Button>}
                </Stack>}
              </Box>
            );
          })}
          {!openExceptions.length && <Typography sx={{ px: 2, pb: 2 }} color="text.secondary" variant="body2">No open exceptions.</Typography>}
        </Box>

        <Box component="section" aria-label="Fleet map" className="dispatch-map-pane">
          <Box className="dispatch-map-actions">
            {mapFocus && <Button size="small" onClick={() => setMapFocus(null)}>Show whole fleet</Button>}
            <FleetMapLink />
          </Box>
          {mapRoutes.length || mapSnapshot.standalone.length ? (
            <MultiRouteMap
              standaloneVehicles={mapSnapshot.standalone}
              showStopSelector
              routes={mapRoutes}
              height="100%"
              showLegend={false}
              selectedRouteId={mapFocus || selectedRouteId}
              displayMode={mapFocus ? 'selected' : 'all'}
              onRouteSelect={(routeId) => {
                if (routeId) setSelectedRouteId(routeId);
              }}
            />
          ) : (
            <Box className="dispatch-empty-map" sx={{ p: 2 }}>
              <Typography variant="body2" color="text.secondary">
                No mapped routes or reporting vehicles are available.
              </Typography>
            </Box>
          )}
          <Typography
            className="dispatch-map-note" variant="caption"
            color="text.secondary"
            sx={{ display: 'block', px: 1.1, py: 0.55, borderTop: '1px solid', borderColor: 'divider' }}
          >
            {locationQuery.isError ? 'Vehicle locations unavailable. Planned stops are still shown.' : 'Vehicles use reported GPS positions. Stop pins remain without GPS.'}
            {locationQuery.isError && <Button size="small" disabled={locationQuery.isFetching} onClick={() => void locationQuery.refetch()}>Retry vehicle locations</Button>}
          </Typography>
        </Box>

        <Box component="section" aria-label="Route queue" className="dispatch-routes-panel" tabIndex={0}>
          <PanelHeader title="Routes by Execution Priority" count={visibleRoutes.length} action="" />
          <Stack>

            {visibleRoutes.map((lane) => {
              const accent = mapRoutes.find(route => route.id === lane.route.id)?.color || theme.palette.primary.main;
              const execution = lane.execution;
              const completed = execution.processedStops;
              const progress = execution.progressPercent;
              const routeState = getRouteDispatchState(lane.route);
              const readiness = getReadiness(lane);
              const assignment = resolveDriverVehicleAssignment({
                selectedDriverId:
                  selectedDriverByRoute[lane.route.id] ?? lane.route.driverId ?? '',
                selectedVehicleId: selectedVehicleByRoute[lane.route.id] || '',
                routeVehicleId: lane.route.vehicleId || null,
                drivers,
              });
              const driverId = assignment.driverId || lane.route.driverId || '';
              const vehicleId = assignment.vehicleId || lane.route.vehicleId || '';
              const editable = isEditableRoute(String(lane.route.status));
              const selected = selectedLane?.route.id === lane.route.id;
              const expanded = selected && expandedRoute === lane.route.id;
              return (
                <Box
                  key={lane.route.id}
                  data-testid={`dispatch-route-card-${lane.route.id}`}
                  data-execution-health={execution.health}
                  data-execution-priority={execution.priorityRank}
                  data-execution-variance={execution.varianceMinutes ?? ''}
                  className="dispatch-route-row"
                  sx={{ bgcolor: selected ? alpha(accent, isDark ? 0.12 : 0.045) : 'transparent' }}
                >
                  <Button
                    variant="text" className="dispatch-route-select"
                    aria-label={`Select ${routeLabel(lane.route)}`}
                    aria-pressed={selected}
                    aria-expanded={expanded}
                    onClick={() => {
                      setSelectedRouteId(lane.route.id);
                      setExpandedRoute(expanded ? null : lane.route.id);
                      if (mapFocus && mapFocus !== lane.route.id) setMapFocus(null);
                    }}
                  >
                    <span className="dispatch-swatch" style={{ backgroundColor: accent }} />
                    <span title={lane.route.id}>{routeLabel(lane.route)}</span>
                    {expanded ? <ExpandMoreOutlined /> : <ChevronRightOutlined />}
                  </Button>
                  <Box className="dispatch-route-summary">
                    <StatusPill
                      label={editable ? readiness.ready ? 'Ready to dispatch' : readiness.blockers[0]?.message || 'Needs review' : routeState.label}
                      tone={editable ? readiness.ready ? 'success' : 'warning' : routeState.tone}
                    />
                    <span>{vehicleNameById[vehicleId] || vehicleId || 'No vehicle'}</span>
                    <span className="dispatch-route-progress"><span>Progress</span><span>{completed} / {lane.stops.length}</span></span>
                  </Box>
                  {expanded && <Stack spacing={1.25} className="dispatch-route-tools">
                    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center">
                      <Box data-testid={`dispatch-execution-status-${lane.route.id}`}>
                        <StatusPill label={execution.label} tone={execution.tone} />
                      </Box>
                      <StatusPill label={formatMiles((lane.route.totalDistanceKm || 0) * kmToMiles)} tone="default" />
                      <Typography variant="caption">{progress}%</Typography>
                      <LinearProgress
                        aria-label={`${routeLabel(lane.route)} stop completion`}
                        aria-valuetext={`${completed} of ${lane.stops.length} stops completed`}
                        variant="determinate" value={progress}
                        color={execution.health === 'delayed' ? 'error' : execution.health === 'at_risk' ? 'warning' : 'success'}
                        sx={{ height: 5, flex: '1 1 40px' }}
                      />
                    </Stack>
                    <Box className="dispatch-route-times">
                      <InfoBlock label="Planned" value={execution.plannedAt ? formatClock(execution.plannedAt) : 'Unavailable'} />
                      <InfoBlock label={execution.basis === 'route_eta' ? 'Route ETA' : 'Confirmed'} value={execution.observedAt ? formatClock(execution.observedAt) : 'No update'} />
                    </Box>
                    <Typography variant="caption" color="text.secondary" data-testid={`dispatch-execution-basis-${lane.route.id}`}>
                      {execution.basisLabel}
                    </Typography>
                    <Box className="dispatch-assignment">
                        <TextField
                          SelectProps={{ MenuProps: { className: "dispatch-menu" } }}
                          select
                          size="small"
                          label="Driver"
                          value={driverId}
                          onChange={(event) => handleDriverSelection(lane.route.id, event.target.value)}
                        >
                          <MenuItem value="">Unassigned</MenuItem>
                          {drivers.map((driver) => (
                            <MenuItem key={driver.id} value={driver.id}>
                              {driverNameById[driver.id]}
                            </MenuItem>
                          ))}
                        </TextField>
                        <TextField
                          SelectProps={{ MenuProps: { className: "dispatch-menu" } }}
                          select
                          size="small"
                          label="Vehicle"
                          value={vehicleId}
                          onChange={(event) =>
                            setSelectedVehicleByRoute((current) => ({
                              ...current,
                              [lane.route.id]: event.target.value,
                            }))
                          }
                        >
                          <MenuItem value="">Unassigned</MenuItem>
                          {vehicles.map((vehicle) => (
                            <MenuItem key={vehicle.id} value={vehicle.id}>
                              {vehicleNameById[vehicle.id]}
                            </MenuItem>
                          ))}
                        </TextField>
                        <TextField
                          size="small"
                          label="Dispatch note"
                          value={dispatchNoteByRoute[lane.route.id] ?? lane.route.dispatchNote ?? ''}
                          onChange={(event) =>
                            setDispatchNoteByRoute((current) => ({
                              ...current,
                              [lane.route.id]: event.target.value,
                            }))
                          }
                        />
                    </Box>
                      <Stack direction="row" spacing={0.65} flexWrap="wrap" useFlexGap alignItems="center">
                        <Button component={RouterLink} to={`/route-runs/${lane.route.id}`} variant="text" size="small" sx={{ fontWeight: 500 }}>
                          View route
                        </Button>
                        <Button
                          variant="outlined"
                          size="small"
                          disabled={!editable || savingRouteId === lane.route.id}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleRouteAction(lane.route.id, 'assign');
                          }}
                          sx={{ fontWeight: 500 }}
                        >
                          Save
                        </Button>
                        <Button
                          variant="contained"
                          size="small"
                          disabled={!editable || !readiness.ready || savingRouteId === lane.route.id}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleRouteAction(lane.route.id, 'dispatch');
                          }}
                          sx={{ fontWeight: 500 }}
                        >
                          Dispatch
                        </Button>
                      </Stack>
                  </Stack>}
                </Box>
              );
            })}
            {visibleRoutes.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>
                No active routes match the current filters.
              </Typography>
            ) : null}
            <Button component={RouterLink} to="/routing" variant="text" sx={{ justifyContent: 'flex-start', fontWeight: 500 }}>
              View all routes
            </Button>
          </Stack>
        </Box>
      </SurfacePanel>

      {!filtersOpen && executionControls}

      <Box className="dispatch-support">
        <SurfacePanel variant="panel" padding={0} className="dispatch-jobs-panel" sx={{ overflow: 'hidden', minWidth: 0 }}>
          <PanelHeader title="Unassigned jobs" count={unassignedJobs.length} action="Window start order" />
          <Stack spacing={0} sx={{ p: 1, maxHeight: 480, overflowY: 'auto' }}>
            {unassignedJobs.slice(0, 12).map((job) => (
              <Box
                key={job.id}
                className="dispatch-job-row"
                sx={{
                  borderBottom: '1px solid',
                  borderColor: 'divider',
                  px: 1,
                  py: 1.5,
                  bgcolor: 'background.paper',
                }}
              >
                <Stack direction="row" spacing={1} justifyContent="space-between" alignItems="flex-start">
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.4 }}>
                      {job.customerName}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.5 }}>
                      {job.id} · {formatTimeWindow(job)}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                      {jobAddress(job)}
                    </Typography>
                    <Stack direction="row" spacing={0.75} alignItems="center" sx={{ mt: 0.8 }}>
                      <StatusPill label={job.priority || 'Normal'} tone={priorityTone(job.priority || '')} />
                      <Typography variant="caption" color="text.secondary">
                        {jobDistanceMiles(job) == null ? 'Distance pending' : formatMiles(jobDistanceMiles(job))}
                      </Typography>
                    </Stack>
                  </Box>
                  <Stack spacing={0.55} alignItems="flex-end">
                    <StatusPill label={String(job.status || 'Ready')} tone={statusTone(job.status)} />
                    <Button
                      variant="outlined"
                      size="small"
                      component={RouterLink}
                      to="/routing"
                      sx={{ minWidth: 72, fontWeight: 500 }}
                    >
                      Assign
                    </Button>
                  </Stack>
                </Stack>
              </Box>
            ))}
            {unassignedJobs.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>
                No unassigned jobs match the current filters.
              </Typography>
            ) : null}
            <Button component={RouterLink} to="/jobs" variant="text" sx={{ justifyContent: 'flex-start', fontWeight: 500 }}>
              View all unassigned jobs
            </Button>
          </Stack>
        </SurfacePanel>

        <SurfacePanel
          variant="panel"
          padding={0}
          sx={{
            overflow: 'hidden',
            minWidth: 0,
            order: 3,
          }}
        >
          <PanelHeader title="Communications" action="" />
          <Stack className="dispatch-communications" spacing={1} sx={{ p: 1.5 }}>

            <SurfacePanel variant="subtle" padding={1}>
              <Typography variant="subtitle2" sx={{ mb: 1, fontWeight: 600 }}>Route conversation</Typography>
              <Stack ref={receiptList} spacing={0.75}>
                {selectedRouteMessages.slice(-5).reverse().map((message) => (
                  <Stack key={message.id} direction="row" spacing={0.9} alignItems="flex-start">
                    <Box
                      sx={{
                        width: 26,
                        height: 26,
                        borderRadius: 999,
                        bgcolor:
                          String(message.senderRole).toUpperCase() === 'DRIVER'
                            ? alpha(trovanColors.semantic.blue, 0.14)
                            : alpha(trovanColors.semantic.success, 0.14),
                        color:
                          String(message.senderRole).toUpperCase() === 'DRIVER'
                            ? trovanColors.semantic.blue
                            : trovanColors.semantic.success,
                        display: 'grid',
                        placeItems: 'center',
                        flex: '0 0 auto',
                      }}
                    >
                      <SendOutlined sx={{ fontSize: 15 }} />
                    </Box>
                    <Box sx={{ minWidth: 0, flex: 1 }}>
                      <Stack direction="row" justifyContent="space-between" spacing={1}>
                        <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
                          {String(message.senderRole).toUpperCase() === 'DRIVER' ? 'Driver' : 'Dispatch'}
                        </Typography>
                        <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
                          {formatClock(message.createdAt)}
                        </Typography>
                      </Stack>
                      <Typography data-receipt-id={message.id} variant="caption" color="text.secondary"
                        sx={{ display: 'block', overflowWrap: 'anywhere', whiteSpace: 'pre-line' }}>
                        {message.body}
                      </Typography>
                    </Box>
                  </Stack>
                ))}
                {selectedRouteMessages.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    No messages yet for the selected route.
                  </Typography>
                ) : null}
                <Stack direction="row" spacing={0.75}>
                  <TextField
                    size="small"
                    label="Type message"
                    value={messageDraft}
                    onChange={(event) => setMessageDraft(event.target.value)}
                    fullWidth
                  />
                  <Button
                    variant="contained"
                    disabled={!selectedLane || !messageDraft.trim() || createMessageMutation.isPending}
                    onClick={async () => {
                      if (!selectedLane || !messageDraft.trim()) return;
                      setError(null);
                      try {
                        await createMessageMutation.mutateAsync({
                          routeRunId: selectedLane.route.id,
                          payload: { body: messageDraft.trim() },
                        });
                        setMessageDraft('');
                      } catch (err: unknown) {
                        setError(getRouteRunsErrorMessage(err));
                      }
                    }}
                    sx={{ fontWeight: 500 }}
                  >
                    Send
                  </Button>
                </Stack>
              </Stack>
            </SurfacePanel>

          </Stack>
        </SurfacePanel>
      </Box>

      <Dialog className="dispatch-dialog"
        open={exceptionDialogOpen}
        onClose={() => setExceptionDialogOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>Create Exception</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }}>
          <TextField
            label="Code"
            value={exceptionForm.code}
            onChange={(event) =>
              setExceptionForm((current) => ({ ...current, code: event.target.value }))
            }
            placeholder="DELAY"
            fullWidth
          />
          <TextField
            label="Message"
            value={exceptionForm.message}
            onChange={(event) =>
              setExceptionForm((current) => ({
                ...current,
                message: event.target.value,
              }))
            }
            multiline
            minRows={4}
            fullWidth
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setExceptionDialogOpen(false)}>Cancel</Button>
          <Button
            variant="contained"
            onClick={() => void submitException()}
            disabled={!selectedLane || !exceptionForm.code.trim() || !exceptionForm.message.trim()}
          >
            Create exception
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog className="dispatch-dialog"
        open={dispatchAllDialogOpen}
        onClose={() => setDispatchAllDialogOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>Dispatch Ready Routes</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 1.5, pt: 2 }}>
          <Typography variant="body2" color="text.secondary">
            {dispatchableRouteIds.length
              ? `${dispatchableRouteIds.length} route${dispatchableRouteIds.length === 1 ? '' : 's'} passed driver, vehicle, stop, and blocker checks.`
              : 'No routes currently pass dispatch readiness checks.'}
          </Typography>
          {visibleRoutes.map((lane) => {
            const readiness = getReadiness(lane);
            return (
              <Stack
                key={lane.route.id}
                direction="row"
                justifyContent="space-between"
                spacing={1}
                sx={{
                  border: '1px solid',
                  borderColor: 'divider',
                  borderRadius: 1,
                  px: 1,
                  py: 0.85,
                }}
              >
                <Typography variant="body2" sx={{ fontWeight: 500 }}>
                  {routeLabel(lane.route)}
                </Typography>
                <StatusPill
                  label={readiness.ready ? 'Ready' : readiness.blockers[0]?.message || 'Blocked'}
                  tone={readiness.ready ? 'success' : 'warning'}
                />
              </Stack>
            );
          })}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDispatchAllDialogOpen(false)}>Cancel</Button>
          <Button
            variant="contained"
            disabled={!dispatchableRouteIds.length || savingRouteId === 'bulk-dispatch'}
            onClick={() => void handleDispatchAll()}
          >
            Dispatch ready routes
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog className="dispatch-dialog"
        open={sendUpdatesDialogOpen}
        onClose={() => setSendUpdatesDialogOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>Send Route Updates</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }}>
          <Typography variant="body2" color="text.secondary">
            This sends a persisted dispatch message to every route currently visible on the board.
          </Typography>
          <TextField
            label="Update message"
            value={bulkUpdateDraft}
            onChange={(event) => setBulkUpdateDraft(event.target.value)}
            multiline
            minRows={3}
            fullWidth
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setSendUpdatesDialogOpen(false)}>Cancel</Button>
          <Button
            variant="contained"
            disabled={!bulkUpdateDraft.trim() || createMessageMutation.isPending}
            onClick={() => void handleSendBulkUpdate()}
          >
            Send updates
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog className="dispatch-dialog"
        open={reassignDialogOpen}
        onClose={() => setReassignDialogOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>Reassign Route</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }}>
          <TextField
            SelectProps={{ MenuProps: { className: "dispatch-menu" } }}
            select
            label="Route"
            value={selectedLane?.route.id || ''}
            onChange={(event) => setSelectedRouteId(event.target.value)}
            fullWidth
          >
            {visibleRoutes.map((lane) => (
              <MenuItem key={lane.route.id} value={lane.route.id}>
                {routeLabel(lane.route)} · {lane.stops.length} stops
              </MenuItem>
            ))}
          </TextField>
          {selectedLane ? (
            <>
              <TextField
                SelectProps={{ MenuProps: { className: "dispatch-menu" } }}
                select
                label="Driver"
                value={selectedDriverByRoute[selectedLane.route.id] ?? selectedLane.route.driverId ?? ''}
                onChange={(event) => handleDriverSelection(selectedLane.route.id, event.target.value)}
                fullWidth
              >
                <MenuItem value="">Unassigned</MenuItem>
                {drivers.map((driver) => (
                  <MenuItem key={driver.id} value={driver.id}>
                    {driverNameById[driver.id]}
                  </MenuItem>
                ))}
              </TextField>
              <TextField
                SelectProps={{ MenuProps: { className: "dispatch-menu" } }}
                select
                label="Vehicle"
                value={selectedVehicleByRoute[selectedLane.route.id] ?? selectedLane.route.vehicleId ?? ''}
                onChange={(event) =>
                  setSelectedVehicleByRoute((current) => ({
                    ...current,
                    [selectedLane.route.id]: event.target.value,
                  }))
                }
                fullWidth
              >
                <MenuItem value="">Unassigned</MenuItem>
                {vehicles.map((vehicle) => (
                  <MenuItem key={vehicle.id} value={vehicle.id}>
                    {vehicleNameById[vehicle.id]}
                  </MenuItem>
                ))}
              </TextField>
            </>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setReassignDialogOpen(false)}>Cancel</Button>
          <Button
            variant="contained"
            disabled={!selectedLane || savingRouteId === selectedLane.route.id}
            onClick={async () => {
              if (!selectedLane) return;
              await handleRouteAction(selectedLane.route.id, 'assign');
              setNotice({ severity: 'success', message: `${routeLabel(selectedLane.route)} assignment saved.` });
              setReassignDialogOpen(false);
            }}
          >
            Save reassignment
          </Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={Boolean(notice)}
        autoHideDuration={3600}
        onClose={() => setNotice(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      >
        {notice ? (
          <Alert severity={notice.severity} variant="filled" onClose={() => setNotice(null)}>
            {notice.message}
          </Alert>
        ) : undefined}
      </Snackbar>
    </Box>
  );
}

function returnRouteId() {
  const id = window.history.state?.dispatchPosition?.expanded;
  return typeof id === 'string' ? id : null;
}

// This history entry alone owns the return position. A fresh visit starts at the top.
// The board mounts after its queries, when the queue has its full scroll height.
function restoreBoardPosition(board: HTMLDivElement | null) {
  if (!board) return;
  const { dispatchPosition, ...otherState } = window.history.state ?? {};
  if (!Number.isFinite(dispatchPosition?.page) || !Number.isFinite(dispatchPosition?.queue)) return;
  const page = board.closest('[data-workspace-scroll]');
  const queue = board.querySelector('.dispatch-routes-panel');
  if (page) page.scrollTop = dispatchPosition.page;
  if (queue) queue.scrollTop = dispatchPosition.queue;
  window.history.replaceState(Object.keys(otherState).length ? otherState : null, '');
}

function ExecutionFilterButton({
  label,
  count,
  active,
  tone = 'default',
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  tone?: 'default' | 'danger' | 'warning' | 'success';
  onClick: () => void;
}) {
  const theme = useTheme();
  const color =
    tone === 'danger'
      ? trovanColors.semantic.danger
      : tone === 'warning'
        ? trovanColors.semantic.warning
        : tone === 'success'
          ? trovanColors.semantic.success
          : theme.palette.primary.main;

  return (
    <Button
      size="small"
      variant={active ? 'contained' : 'outlined'}
      aria-pressed={active}
      onClick={onClick}
      sx={{
        minHeight: 34,
        borderColor: alpha(color, active ? 0.9 : 0.4),
        bgcolor: active ? color : 'transparent',
        color: active ? theme.palette.getContrastText(color) : 'text.primary',
        fontWeight: 500,
        '&:hover': {
          borderColor: color,
          bgcolor: active ? color : alpha(color, 0.08),
        },
      }}
    >
      {label} · {count}
    </Button>
  );
}

// Keep semantic colors legible inside SurfacePanel's inherited text styles.
function StatusPill({ label, tone = 'default' }: { label: string; tone?: StatusPillTone }) {
  const dark = useTheme().palette.mode === 'dark';
  const colors = {
    default: dark ? '#c4ccd8' : '#566273',
    success: dark ? '#7de2ad' : '#137c4b',
    danger: dark ? '#ffa29e' : '#b42318',
    warning: dark ? '#ffd08a' : '#925400',
    info: dark ? '#9dccff' : '#175cd3',
    accent: dark ? '#7edbca' : '#09665e',
  };
  return <BaseStatusPill label={label} tone={tone} sx={{ '& .MuiTypography-root': { color: colors[tone], fontWeight: 500 } }} />;
}

function PanelHeader({
  title,
  count,
  action,
}: {
  title: string;
  count?: number;
  action: string;
}) {
  return (
    <Stack
      direction="row"
      justifyContent="space-between"
      alignItems="center"
      flexWrap="wrap"
      gap={0.75}
      sx={{ px: 2, py: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}
    >
      <Stack direction="row" spacing={0.75} alignItems="center" sx={{ minWidth: 0 }}>
        <Typography variant="h6" sx={{ fontWeight: 600 }}>
          {title}
        </Typography>
        {count != null && <StatusPill label={String(count)} tone={count ? 'info' : 'default'} />}
      </Stack>
      {action ? (
        <Stack direction="row" spacing={0.4} alignItems="center">
          <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 500 }}>
            {action}
          </Typography>
        </Stack>
      ) : null}
    </Stack>
  );
}

function InfoBlock({ label, value }: { label: string; value: string }) {
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', fontWeight: 500 }}>
        {label}
      </Typography>
      <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
        {value}
      </Typography>
    </Box>
  );
}
