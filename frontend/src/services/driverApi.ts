import { unwrapApiData } from '@shared/contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, getSession, isAuthBypassed } from './api.session';
import {
  type DriverManifestRecord,
  type DriverManifestRouteRecord,
  isRecord,
} from './api.types';
import {
  getPreviewTrackingCoordinate,
  isPreview,
  previewState,
} from './api.preview';
import { queryKeys } from './queryKeys';

const terminalStops = new Set(['SERVICED', 'FAILED', 'RESCHEDULED', 'SKIPPED']);
const activeStops = new Set(['PENDING', 'DISPATCHED', 'ARRIVED']);
// Accept both the persisted RouteStatus and the documented legacy lifecycle.
const routeStatuses = new Set(['planned', 'assigned', 'draft', 'simulated', 'optimized', 'approved',
  'dispatched', 'in_progress', 'completed', 'failed', 'cancelled']);
const terminalRoute = (status: string) => ['completed', 'failed', 'cancelled'].includes(status);
const recordId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z\d][a-z\d_-]*$/i.test(value);
const identified = (value: unknown): value is Record<string, unknown> & { id: string } =>
  isRecord(value) && recordId(value.id);
const invalidManifest = () => new Error('The driver manifest did not contain a verifiable assignment list.');
const numberOrNull = (value: unknown): number | null => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
const verifiedLocation = (value: unknown) => {
  if (!isRecord(value)) return null;
  const latitude = numberOrNull(value.latitude), longitude = numberOrNull(value.longitude);
  return latitude !== null && Math.abs(latitude) <= 90 && longitude !== null && Math.abs(longitude) <= 180
    ? { latitude, longitude } : null;
};

const normalizeStop = (value: unknown) => {
  if (!isRecord(value) || !recordId(value.id) || typeof value.status !== 'string') throw invalidManifest();
  const status = value.status.toUpperCase();
  if (!terminalStops.has(status) && !activeStops.has(status)) throw invalidManifest();
  const record = value;
  const presentation = isRecord(record.presentation) ? record.presentation : {};
  const proofRequirements = isRecord(record.proofRequirements)
    ? record.proofRequirements
    : {};
  const proofStatus = isRecord(record.proofStatus) ? record.proofStatus : {};
  const proofRequired = typeof proofStatus.proofRequired === 'boolean'
    ? proofStatus.proofRequired
    : typeof record.proofRequired === 'boolean'
      ? record.proofRequired
      : null;
  const normalizedProofRequirements = {
    signature:
      proofRequirements.signature === 'required' ||
      proofRequirements.signature === 'optional' ||
      proofRequirements.signature === 'not_required' ||
      proofRequirements.signature === 'unknown'
        ? proofRequirements.signature
        : proofRequired
          ? 'required'
          : 'unknown',
    bol:
      proofRequirements.bol === 'required' ||
      proofRequirements.bol === 'optional' ||
      proofRequirements.bol === 'not_required' ||
      proofRequirements.bol === 'unknown'
        ? proofRequirements.bol
        : 'unknown',
    documents:
      proofRequirements.documents === 'required' ||
      proofRequirements.documents === 'optional' ||
      proofRequirements.documents === 'not_required' ||
      proofRequirements.documents === 'unknown'
        ? proofRequirements.documents
        : 'unknown',
  } as const;
  return {
    id: value.id,
    stopSequence:
      typeof record.stopSequence === 'number' ? record.stopSequence : 0,
    status,
    plannedArrival:
      typeof record.plannedArrival === 'string' ? record.plannedArrival : null,
    actualArrival:
      typeof record.actualArrival === 'string' ? record.actualArrival : null,
    actualDeparture:
      typeof record.actualDeparture === 'string' ? record.actualDeparture : null,
    notes: typeof record.notes === 'string' ? record.notes : null,
    presentation: {
      customerName:
        typeof presentation.customerName === 'string'
          ? presentation.customerName
          : null,
      customerPhone:
        typeof presentation.customerPhone === 'string'
          ? presentation.customerPhone
          : null,
      customerEmail:
        typeof presentation.customerEmail === 'string'
          ? presentation.customerEmail
          : null,
      address:
        typeof presentation.address === 'string'
          ? presentation.address
          : null,
      location: verifiedLocation(presentation.location),
      instructions:
        typeof presentation.instructions === 'string'
          ? presentation.instructions
          : null,
      timeWindowStart:
        typeof presentation.timeWindowStart === 'string'
          ? presentation.timeWindowStart
          : null,
      timeWindowEnd:
        typeof presentation.timeWindowEnd === 'string'
          ? presentation.timeWindowEnd
          : null,
    },
    proofRequirements: normalizedProofRequirements,
    proofStatus: {
      proofRequired,
      proofCaptured: proofStatus.proofCaptured === true,
      signatureCaptured: proofStatus.signatureCaptured === true,
      bolCaptured: proofStatus.bolCaptured === true,
      documentsCaptured: proofStatus.documentsCaptured === true,
      bolSkipped: proofStatus.bolSkipped === true,
      documentsSkipped: proofStatus.documentsSkipped === true,
      requiredProofComplete:
        typeof proofStatus.requiredProofComplete === 'boolean'
          ? proofStatus.requiredProofComplete
          : proofRequired === false,
      proofCount: Number(proofStatus.proofCount || 0),
      capturedCount: Number(proofStatus.capturedCount ?? proofStatus.proofCount ?? 0),
      skippedCount: Number(proofStatus.skippedCount || 0),
      signatureProofId:
        typeof proofStatus.signatureProofId === 'string'
          ? proofStatus.signatureProofId
          : null,
      bolProofIds: Array.isArray(proofStatus.bolProofIds)
        ? proofStatus.bolProofIds.filter((item): item is string => typeof item === 'string')
        : [],
      documentProofIds: Array.isArray(proofStatus.documentProofIds)
        ? proofStatus.documentProofIds.filter((item): item is string => typeof item === 'string')
        : [],
    },
  };
};

const normalizeManifestRoute = (value: unknown): DriverManifestRouteRecord => {
  if (!isRecord(value) || !isRecord(value.routeRun) || !Array.isArray(value.stops)) throw invalidManifest();
  const record = value;
  const routeRun = value.routeRun;
  if (!recordId(routeRun.id) || typeof routeRun.status !== 'string') throw invalidManifest();
  const routeStatus = routeRun.status.toLowerCase();
  if (!routeStatuses.has(routeStatus)) throw invalidManifest();
  const vehicle = identified(record.vehicle) ? record.vehicle : null;
  const latestTelemetry = isRecord(record.latestTelemetry)
    ? record.latestTelemetry
    : null;
  const messageSummary = isRecord(record.messageSummary)
    ? record.messageSummary
    : {};
  const normalizedStops = value.stops.map(normalizeStop);
  const byId = new Map(normalizedStops.map(stop => [stop.id, stop]));
  if (byId.size !== normalizedStops.length) throw invalidManifest();
  let nextStop = null;
  if ('nextStop' in record) {
    // A deliberate null is authoritative; never substitute another assignment.
    if (record.nextStop !== null) {
      if (!isRecord(record.nextStop) || !recordId(record.nextStop.id)) throw invalidManifest();
      const found = byId.get(record.nextStop.id);
      if (!found || (record.nextStop.status !== undefined && (
        typeof record.nextStop.status !== 'string' || record.nextStop.status.toUpperCase() !== found.status
      ))) throw invalidManifest();
      if (activeStops.has(found.status)) nextStop = found;
    }
  } else {
    // Older servers omitted nextStop. Use only known, non-terminal stops in this route.
    nextStop = normalizedStops.find(stop => activeStops.has(stop.status)) ?? null;
  }
  if (terminalRoute(routeStatus)) nextStop = null;
  const completedStops = normalizedStops.filter(stop => terminalStops.has(stop.status)).length;
  const observed = verifiedLocation(latestTelemetry);

  return {
    routeRun: {
      id: routeRun.id,
      status: routeStatus,
      workflowStatus:
        typeof routeRun.workflowStatus === 'string'
          ? routeRun.workflowStatus
          : null,
      plannedStart:
        typeof routeRun.plannedStart === 'string' ? routeRun.plannedStart : null,
      actualStart:
        typeof routeRun.actualStart === 'string' ? routeRun.actualStart : null,
      completedAt:
        typeof routeRun.completedAt === 'string' ? routeRun.completedAt : null,
      totalDistanceKm:
        typeof routeRun.totalDistanceKm === 'number'
          ? routeRun.totalDistanceKm
          : null,
      totalDurationMinutes:
        typeof routeRun.totalDurationMinutes === 'number'
          ? routeRun.totalDurationMinutes
          : null,
      vehicleId:
        typeof routeRun.vehicleId === 'string' ? routeRun.vehicleId : null,
    },
    stops: normalizedStops,
    nextStop,
    vehicle: vehicle
      ? {
          id: vehicle.id,
          make: typeof vehicle.make === 'string' ? vehicle.make : 'Vehicle',
          model: typeof vehicle.model === 'string' ? vehicle.model : 'Unknown',
          licensePlate:
            typeof vehicle.licensePlate === 'string'
              ? vehicle.licensePlate
              : 'Pending',
          status:
            typeof vehicle.status === 'string' ? vehicle.status : undefined,
        }
      : null,
    latestTelemetry: observed && latestTelemetry && typeof latestTelemetry.timestamp === 'string' &&
      Number.isFinite(Date.parse(latestTelemetry.timestamp))
      ? {
          ...observed,
          speed: numberOrNull(latestTelemetry.speed),
          heading: numberOrNull(latestTelemetry.heading),
          timestamp: latestTelemetry.timestamp,
        }
      : null,
    progress: {
      totalStops: normalizedStops.length,
      completedStops,
      remainingStops: normalizedStops.length - completedStops,
      nextStopId: nextStop?.id ?? null,
    },
    messageSummary: {
      unreadCount: Number(messageSummary.unreadCount || 0),
      lastMessageAt:
        typeof messageSummary.lastMessageAt === 'string'
          ? messageSummary.lastMessageAt
          : null,
    },
  };
};

const buildPreviewManifest = async (): Promise<DriverManifestRecord> => {
  const session = await getSession().catch(() => ({
    user: {
      email: 'preview@trovan.local',
      role: 'dispatcher',
      roles: ['DISPATCHER'],
      id: 'preview-user',
    },
  }));
  const sessionEmail = session.user.email?.toLowerCase?.() ?? '';
  const preferredDriver =
    previewState.drivers.find((driver) =>
      `${driver.firstName}.${driver.lastName}@trovan.local`
        .toLowerCase()
        .includes(sessionEmail.split('@')[0] || ''),
    ) ?? previewState.drivers[0];
  const routes = previewState.routes.filter(
    (route) => route.driverId === preferredDriver?.id,
  );

  return {
    generatedAt: new Date().toISOString(),
    driver: {
      id: preferredDriver?.id || 'preview-driver',
      firstName: preferredDriver?.firstName || 'Preview',
      lastName: preferredDriver?.lastName || 'Driver',
      email: `${preferredDriver?.firstName || 'preview'}.${preferredDriver?.lastName || 'driver'}@trovan.local`
        .toLowerCase(),
      phone: '(555) 010-2121',
      currentVehicleId: routes[0]?.vehicleId || null,
    },
    routes: routes.map((route) => {
      const coordinate = getPreviewTrackingCoordinate(route);
      const vehicle = previewState.vehicles.find(
        (candidate) => candidate.id === route.vehicleId,
      );
      const routeStatus = String(route.status || '').toLowerCase();
      const routeCompleted = routeStatus === 'completed';
      const stops = (route.optimizedStops || []).map((_stop, index) => {
        const job = previewState.jobs.find((item) => item.id === route.jobIds[index]);
        const signatureRequirement =
          (index === route.jobIds.length - 1 ? 'required' : 'not_required') as
            | 'required'
            | 'not_required';
        return {
          id: `${route.id}-stop-${index + 1}`,
          stopSequence: index + 1,
          status:
            routeCompleted
              ? 'SERVICED'
              : index === 0 && routeStatus === 'in_progress'
                ? 'ARRIVED'
                : 'PENDING',
          plannedArrival: null,
          actualArrival:
            routeCompleted
              ? route.dispatchedAt || route.completedAt || route.createdAt || new Date().toISOString()
              : index === 0 && routeStatus === 'in_progress'
              ? new Date().toISOString()
              : null,
          actualDeparture: routeCompleted ? route.completedAt || new Date().toISOString() : null,
          notes: null,
          presentation: {
            customerName: job?.customerName || `Preview customer ${index + 1}`,
            customerPhone: null,
            customerEmail: null,
            address: _stop.address || job?.deliveryAddress || 'Address pending',
            location: _stop.location || null,
            instructions: index === 0 ? 'Use the loading dock entrance.' : null,
            timeWindowStart: null,
            timeWindowEnd: null,
          },
          proofRequirements: {
            signature: signatureRequirement,
            bol: 'optional' as const,
            documents: 'optional' as const,
          },
          proofStatus: {
            proofRequired: index === route.jobIds.length - 1,
            proofCaptured: false,
            signatureCaptured: false,
            bolCaptured: false,
            documentsCaptured: false,
            bolSkipped: false,
            documentsSkipped: false,
            requiredProofComplete: index !== route.jobIds.length - 1,
            proofCount: 0,
            capturedCount: 0,
            skippedCount: 0,
            signatureProofId: null,
            bolProofIds: [],
            documentProofIds: [],
          },
        };
      });
      const completedStops = stops.filter((stop) =>
        terminalStops.has(String(stop.status).toUpperCase()),
      ).length;

      return {
        routeRun: {
          id: route.id,
          status: String(route.status),
          workflowStatus: route.workflowStatus || null,
          plannedStart: null,
          completedAt: route.completedAt || null,
          totalDistanceKm: route.totalDistanceKm || null,
          totalDurationMinutes: route.totalDurationMinutes || null,
          vehicleId: route.vehicleId || null,
        },
        stops,
        nextStop:
          stops.find(
            (stop) =>
              activeStops.has(String(stop.status).toUpperCase()),
          ) || null,
        vehicle: vehicle
          ? {
              id: vehicle.id,
              make: vehicle.make || 'Vehicle',
              model: vehicle.model || 'Unknown',
              licensePlate: vehicle.licensePlate || 'Pending',
              status: vehicle.status,
            }
          : null,
        latestTelemetry: coordinate
          ? {
              latitude: coordinate.latitude,
              longitude: coordinate.longitude,
              speed: 18,
              heading: 92,
              timestamp: new Date().toISOString(),
            }
          : null,
        progress: {
          totalStops: stops.length,
          completedStops,
          remainingStops: Math.max(stops.length - completedStops, 0),
          nextStopId:
            stops.find(
              (stop) =>
                activeStops.has(String(stop.status).toUpperCase()),
            )?.id || null,
        },
        messageSummary: {
          unreadCount: route.status === 'in_progress' ? 1 : 0,
          lastMessageAt: route.status === 'in_progress' ? new Date().toISOString() : null,
        },
      };
    }),
  };
};

export const getDriverManifest = async (): Promise<DriverManifestRecord> => {
  if (isPreview() || isAuthBypassed()) {
    return buildPreviewManifest();
  }

  const response = await apiFetch('/api/driver/manifest');
  const data = unwrapApiData<{ ok?: boolean } & Record<string, unknown>>(
    await response.json(),
  );
  if (!isRecord(data) || !identified(data.driver)) throw invalidManifest();
  const hasItems = 'items' in data;
  const rows = hasItems ? data.items : data.routes;
  // A manifest is the whole assignment set, never a paginated count. A mixed,
  // partial or contradictory wire shape must not turn into a green empty state.
  if (!Array.isArray(rows) || (hasItems && 'routes' in data) ||
      ('total' in data && data.total !== rows.length)) throw invalidManifest();
  const routes = rows.map(normalizeManifestRoute);
  if (new Set(routes.map(route => route.routeRun.id)).size !== routes.length) throw invalidManifest();
  const driver = data.driver;

  return {
    generatedAt:
      typeof data.generatedAt === 'string'
        ? data.generatedAt
        : '',
    driver: {
      id: driver.id,
      firstName:
        typeof driver.firstName === 'string' ? driver.firstName : 'Driver',
      lastName:
        typeof driver.lastName === 'string' ? driver.lastName : 'Unknown',
      email: typeof driver.email === 'string' ? driver.email : '',
      phone: typeof driver.phone === 'string' ? driver.phone : '',
      currentVehicleId:
        typeof driver.currentVehicleId === 'string'
          ? driver.currentVehicleId
          : null,
    },
    routes,
  };
};

export const useDriverManifestQuery = () =>
  useQuery({
    queryKey: queryKeys.driverManifest,
    queryFn: getDriverManifest,
    // Refresh on foreground return if stale; no background polling.
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
