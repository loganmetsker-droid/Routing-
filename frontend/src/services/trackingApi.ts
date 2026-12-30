import { unwrapApiData } from '@shared/contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from './api.session';
import {
  buildPreviewTrackingSnapshot,
  buildPreviewVehicleTrackingHistory,
  isPreview,
  nowIso,
} from './api.preview';
import { getTrackingSocket } from './socket';
import type {
  JsonRecord,
  TrackingLocationsSnapshot,
  TrackingReadiness,
  TrackingStatistics,
  TrackingVehicleHistory,
  TrackingVehicleLocation,
} from './api.types';
import { isRecord } from './api.types';
import { queryKeys } from './queryKeys';

const normalizeTrackingLocation = (
  location: unknown,
): TrackingVehicleLocation | null => {
  const value = isRecord(location) ? location : {};
  const nestedLocation = isRecord(value.location) ? value.location : {};
  // A null or blank reading is not a reported position at zero degrees.
  const numericReading = (raw: unknown) =>
    typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN;
  const speed = numericReading(value.speed);
  const heading = numericReading(value.heading);
  const latitude = numericReading(
    value.latitude ?? value.lat ?? nestedLocation.lat ?? nestedLocation.latitude,
  );
  const longitude = numericReading(
    value.longitude ?? value.lng ?? nestedLocation.lng ?? nestedLocation.longitude,
  );

  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  const rawTimestamp = value.timestamp;
  const timestamp =
    typeof rawTimestamp === 'string'
      ? rawTimestamp
      : rawTimestamp instanceof Date
        ? rawTimestamp.toISOString()
        : '';

  return {
    vehicleId: String(value.vehicleId ?? value.id ?? ''),
    latitude,
    longitude,
    ...(typeof value.accuracyMeters === 'number' && Number.isFinite(value.accuracyMeters) && value.accuracyMeters >= 0
      ? { accuracyMeters: value.accuracyMeters } : {}),
    speed: Number.isFinite(speed) ? speed : undefined,
    heading: Number.isFinite(heading) ? heading : undefined,
    timestamp,
    vehicleInfo:
      isRecord(value.vehicleInfo) ||
      value.licensePlate ||
      value.make ||
      value.model
        ? {
            licensePlate:
              typeof value.licensePlate === 'string'
                ? value.licensePlate
                : undefined,
            make: typeof value.make === 'string' ? value.make : undefined,
            model: typeof value.model === 'string' ? value.model : undefined,
            status: typeof value.status === 'string' ? value.status : undefined,
            vehicleType:
              typeof value.vehicleType === 'string'
                ? value.vehicleType
                : undefined,
            ...(isRecord(value.vehicleInfo) ? value.vehicleInfo : {}),
          }
        : undefined,
  };
};

// HTTP moves the first collection to items. Socket and older responses
// keep the named field. Never present a truncated HTTP list as an empty map.
function trackingRows(data: JsonRecord, name: 'vehicles' | 'history'): unknown[] | null {
  const rows = 'items' in data ? data.items : data[name];
  return Array.isArray(rows) && (!('total' in data) || data.total === rows.length) ? rows : null;
}

const normalizeTrackingSnapshot = (
  payload: unknown,
): TrackingLocationsSnapshot | null => {
  const data = isRecord(payload)
    ? isRecord(payload.data)
      ? payload.data
      : payload
    : {};
  const rawVehicles = trackingRows(data, 'vehicles');
  if (!rawVehicles) return null;
  const vehicles = rawVehicles
    .map(normalizeTrackingLocation)
    .filter(
      (item: TrackingVehicleLocation | null): item is TrackingVehicleLocation =>
        Boolean(item),
    );

  const summary = isRecord(data.summary) ? data.summary : null;

  return {
    vehicles,
    timestamp: String(data.timestamp || data.generatedAt || nowIso()),
    count: Number(data.count ?? vehicles.length),
    summary: summary
      ? {
          activeVehicles: Number(summary.activeVehicles ?? vehicles.length),
          staleVehicles: Number(summary.staleVehicles ?? 0),
          totalVehiclesInOrganization: Number(
            summary.totalVehiclesInOrganization ?? vehicles.length,
          ),
        }
      : undefined,
  };
};

export const normalizeTrackingHistoryResponse = (
  payload: unknown,
  requestedVehicleId: string,
  requestedHours: number,
): TrackingVehicleHistory => {
  const unwrapped = unwrapApiData<unknown>(payload);
  const value = isRecord(unwrapped) ? unwrapped : {};
  const rawHistory = trackingRows(value, 'history');
  if (!rawHistory) throw new Error('Location history is incomplete. Please refresh.');
  const history = rawHistory
    .map(normalizeTrackingLocation)
    .filter(
      (item: TrackingVehicleLocation | null): item is TrackingVehicleLocation =>
        Boolean(item && Number.isFinite(new Date(item.timestamp).getTime())),
    )
    .sort(
      (left, right) =>
        new Date(left.timestamp).getTime() - new Date(right.timestamp).getTime(),
    );
  const rangeHours = Math.max(
    1,
    Math.min(168, Number(value.rangeHours ?? requestedHours) || 24),
  );

  return {
    vehicleId:
      typeof value.vehicleId === 'string' ? value.vehicleId : requestedVehicleId,
    organizationId:
      typeof value.organizationId === 'string' ? value.organizationId : undefined,
    rangeHours,
    count: history.length,
    pointLimit: Number(value.pointLimit ?? 1000),
    pointLimitReached: Boolean(value.pointLimitReached),
    order: 'ascending',
    source: value.source === 'preview' ? 'preview' : 'telemetry',
    oldestAt:
      typeof value.oldestAt === 'string' ? value.oldestAt : history[0]?.timestamp,
    newestAt:
      typeof value.newestAt === 'string'
        ? value.newestAt
        : history.at(-1)?.timestamp,
    history,
  };
};

export const normalizeTrackingReadiness = (
  payload: unknown,
): TrackingReadiness | null => {
  const data = unwrapApiData<unknown>(payload);
  const value = isRecord(data) ? data : {};
  const summary = isRecord(value.summary) ? value.summary : {};

  if (!('ready' in value) && !('summary' in value)) {
    return null;
  }

  return {
    ready: Boolean(value.ready),
    checkedAt: String(value.checkedAt ?? nowIso()),
    organizationId:
      typeof value.organizationId === 'string' ? value.organizationId : undefined,
    summary: {
      telemetryRecords: Number.isFinite(Number(summary.telemetryRecords))
        ? Number(summary.telemetryRecords)
        : 0,
      vehiclesTracked: Number.isFinite(Number(summary.vehiclesTracked))
        ? Number(summary.vehiclesTracked)
        : 0,
      activeVehicles: Number.isFinite(Number(summary.activeVehicles))
        ? Number(summary.activeVehicles)
        : 0,
      latestTelemetryAt:
        typeof summary.latestTelemetryAt === 'string'
          ? summary.latestTelemetryAt
          : undefined,
    },
  };
};

export const waitForTrackingEvent = async <T,>(
  eventName: string,
  trigger: () => void,
  fallback: T,
  timeoutMs = 5000,
): Promise<T> => {
  if (isPreview()) {
    return fallback;
  }

  return new Promise((resolve) => {
    const socket = getTrackingSocket();
    let settled = false;
    let timeoutId = 0;

    const cleanup = () => {
      socket.off(eventName, handleEvent);
      socket.off('connect', handleConnect);
      socket.off('connect_error', handleFailure);
      if (timeoutId) {
        window.clearTimeout(timeoutId);
      }
    };

    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const handleEvent = (payload: JsonRecord) =>
      finish(((payload.data ?? payload) as T) || fallback);
    const handleConnect = () => trigger();
    const handleFailure = () => finish(fallback);

    socket.on(eventName, handleEvent);
    socket.on('connect', handleConnect);
    socket.on('connect_error', handleFailure);

    timeoutId = window.setTimeout(() => finish(fallback), timeoutMs);

    if (socket.connected) {
      trigger();
    } else {
      socket.connect();
    }
  });
};

export const getTrackingLocations = async (): Promise<TrackingLocationsSnapshot> => {
  if (isPreview()) {
    return buildPreviewTrackingSnapshot();
  }

  const response = await apiFetch('/api/tracking/overview');
  const payload = await response.json();
  const data = unwrapApiData<unknown>(payload);
  const snapshot = normalizeTrackingSnapshot(data);
  if (!snapshot) throw new Error('Tracking data is incomplete. Please refresh.');
  return snapshot;
};

export const subscribeToTrackingLocations = (
  onSnapshot: (snapshot: TrackingLocationsSnapshot) => void,
): (() => void) => {
  if (isPreview()) {
    onSnapshot(buildPreviewTrackingSnapshot());
    return () => undefined;
  }

  const socket = getTrackingSocket();
  const handleSnapshot = (payload: unknown) => {
    const snapshot = normalizeTrackingSnapshot(payload);
    if (snapshot) onSnapshot(snapshot);
  };
  const handleConnect = () => {
    socket.emit('subscribe:locations');
  };

  void getTrackingLocations()
    .then((snapshot) => onSnapshot(snapshot))
    .catch((error) => {
      console.error('Error fetching initial tracking snapshot:', error);
    });

  socket.on('vehicle:locations', handleSnapshot);
  socket.on('connect', handleConnect);

  if (socket.connected) {
    socket.emit('subscribe:locations');
  } else {
    socket.connect();
  }

  return () => {
    socket.off('vehicle:locations', handleSnapshot);
    socket.off('connect', handleConnect);
  };
};

export const getVehicleTrackingHistory = async (
  vehicleId: string,
  hours = 24,
): Promise<TrackingVehicleHistory> => {
  if (!vehicleId) {
    return normalizeTrackingHistoryResponse({ history: [] }, vehicleId, hours);
  }

  if (isPreview()) {
    return buildPreviewVehicleTrackingHistory(vehicleId, hours);
  }

  const response = await apiFetch(`/api/tracking/history/${vehicleId}?hours=${hours}`);
  const payload = await response.json();

  return normalizeTrackingHistoryResponse(payload, vehicleId, hours);
};

export const getTrackingStatistics = async (): Promise<TrackingStatistics | null> => {
  if (isPreview()) {
    const snapshot = buildPreviewTrackingSnapshot();
    return {
      totalRecords: snapshot.count,
      vehiclesTracked: snapshot.count,
      oldestRecord: snapshot.vehicles[0]?.timestamp,
      newestRecord: snapshot.vehicles[0]?.timestamp,
    };
  }

  const readiness = await getTrackingReadiness();
  if (!readiness) {
    return null;
  }

  return {
    totalRecords: readiness.summary.telemetryRecords,
    vehiclesTracked: readiness.summary.vehiclesTracked,
    newestRecord: readiness.summary.latestTelemetryAt,
  };
};

export const sendDriverTelemetry = async (payload: {
  vehicleId: string;
  lat: number;
  lng: number;
  speed?: number | null;
  heading?: number | null;
  timestamp?: string;
  metadata?: Record<string, unknown>;
}) => {
  if (isPreview()) {
    return { accepted: true };
  }
  const response = await apiFetch('/api/tracking/ingest', {
    method: 'POST',
    body: JSON.stringify({
      vehicleId: payload.vehicleId,
      lat: payload.lat,
      lng: payload.lng,
      speed: payload.speed ?? undefined,
      heading: payload.heading ?? undefined,
      timestamp: payload.timestamp || nowIso(),
      metadata: payload.metadata || { source: 'driver-pwa' },
    }),
  });
  return response.json();
};

export const getTrackingReadiness = async (): Promise<TrackingReadiness | null> => {
  if (isPreview()) {
    const snapshot = buildPreviewTrackingSnapshot();
    return {
      ready: true,
      checkedAt: nowIso(),
      summary: {
        telemetryRecords: snapshot.count,
        vehiclesTracked: snapshot.count,
        activeVehicles: snapshot.count,
        latestTelemetryAt: snapshot.timestamp,
      },
    };
  }

  try {
    const response = await apiFetch('/api/tracking/readiness');
    return normalizeTrackingReadiness(await response.json());
  } catch (error) {
    console.error('Error fetching tracking readiness:', error);
    return null;
  }
};

export const useTrackingLocationsQuery = () =>
  useQuery({
    queryKey: queryKeys.trackingOverview,
    queryFn: getTrackingLocations,
  });

export const useVehicleTrackingHistoryQuery = (
  vehicleId: string,
  hours: number,
) =>
  useQuery({
    queryKey: queryKeys.trackingHistory(vehicleId, hours),
    queryFn: () => getVehicleTrackingHistory(vehicleId, hours),
    enabled: Boolean(vehicleId),
    staleTime: 30_000,
  });

export const useTrackingReadinessQuery = () =>
  useQuery({
    queryKey: queryKeys.trackingReadiness,
    queryFn: getTrackingReadiness,
  });

export const useTrackingStatisticsQuery = () =>
  useQuery({
    queryKey: queryKeys.trackingStatistics,
    queryFn: getTrackingStatistics,
  });
