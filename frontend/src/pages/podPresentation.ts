import type { StatusPillTone } from '../components/StatusPill';
import type { RouteRunRecord, RouteRunStopRecord } from '../features/dispatch/api/routeRunsApi';

export function serializePodCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  const firstMeaningful = raw.replace(/^[\s\p{Cc}]*/u, '').charAt(0);
  const literal = ['=', '+', '-', '@'].includes(firstMeaningful) ? `'${raw}` : raw;
  return `"${literal.replace(/"/g, '""')}"`;
}

export type PodStatus = 'Evidence complete' | 'Evidence incomplete' | 'Evidence pending' | 'Evidence missing' | 'Not required' | 'Unknown';

export type PodRow = {
  id: string;
  status: PodStatus;
  tone: StatusPillTone;
  operationalAt: string;
  operationalDate: string;
  operationalTime: string;
  timestampLabel: 'Stop departed' | 'Stop arrived' | 'Planned arrival' | 'Unknown';
  customerName: string;
  customerLocation: string;
  driverName: string;
  driverMeta: string;
  routeLabel: string;
  stopNumber: number;
  jobLabel: string;
  route: RouteRunRecord | null;
  stop: RouteRunStopRecord;
  validation: string;
  recipientName: string;
  recipientTitle: string;
};

export function resolvePodTimezone(value?: string | null) {
  if (value) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0));
      return { timeZone: value, fallback: false };
    } catch {
      // The explicit UTC fallback keeps timestamps stable and reviewable.
    }
  }
  return { timeZone: 'UTC', fallback: true };
}

export function formatDateParts(value?: string | null, requestedTimezone?: string | null) {
  const resolved = resolvePodTimezone(requestedTimezone);
  if (!value) return { date: 'Unknown', time: 'Unknown', timezone: resolved.timeZone };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { date: 'Unknown', time: 'Unknown', timezone: resolved.timeZone };
  return {
    date: new Intl.DateTimeFormat('en-US', { timeZone: resolved.timeZone, month: 'short', day: 'numeric', year: 'numeric' }).format(date),
    time: new Intl.DateTimeFormat('en-US', { timeZone: resolved.timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(date),
    timezone: resolved.timeZone,
  };
}

export function rowStatus(stop: RouteRunStopRecord): { label: PodStatus; tone: StatusPillTone; validation: string } {
  const proof = stop.proofStatus;
  const proofRequired = proof?.proofRequired ?? stop.proofRequired;
  if (proofRequired == null) return { label: 'Unknown', tone: 'default', validation: 'Proof requirement is unknown' };
  if (proofRequired === false) return { label: 'Not required', tone: 'default', validation: 'No proof required' };
  if (proof?.requiredProofComplete) return { label: 'Evidence complete', tone: 'success', validation: 'Required evidence complete' };
  if (proof?.proofCaptured || Number(proof?.capturedCount || 0) > 0) return { label: 'Evidence incomplete', tone: 'warning', validation: 'Required evidence incomplete' };
  if (!stop.actualDeparture && ['PENDING', 'ARRIVED'].includes(stop.status)) {
    return { label: 'Evidence pending', tone: 'info', validation: 'Proof is due before service is recorded' };
  }
  return { label: 'Evidence missing', tone: 'danger', validation: 'Required evidence missing' };
}

export function buildPodRows(routes: RouteRunRecord[], stops: RouteRunStopRecord[], drivers: { id: string; firstName?: string; lastName?: string }[] = [], vehicles: { id: string; make?: string; model?: string }[] = [], timezone = 'UTC'): PodRow[] {
  const routesById = new Map(routes.map((route) => [route.id, route]));
  const driversById = new Map(drivers.map((driver) => [driver.id, driver]));
  const vehiclesById = new Map(vehicles.map((vehicle) => [vehicle.id, vehicle]));
  return stops.slice().sort((a, b) => String(a.routeId).localeCompare(String(b.routeId)) || Number(a.stopSequence || 0) - Number(b.stopSequence || 0)).map((stop, index) => {
    const route = routesById.get(stop.routeId) || null;
    const driver = route?.driverId ? driversById.get(route.driverId) : null;
    const vehicle = route?.vehicleId ? vehiclesById.get(route.vehicleId) : null;
    const status = rowStatus(stop);
    const timestamp = stop.actualDeparture || stop.actualArrival || stop.plannedArrival || null;
    const timestampLabel = stop.actualDeparture ? 'Stop departed' : stop.actualArrival ? 'Stop arrived' : stop.plannedArrival ? 'Planned arrival' : 'Unknown';
    const dateParts = formatDateParts(timestamp, timezone);
    return {
      id: stop.id, status: status.label, tone: status.tone,
      operationalAt: `${dateParts.date} ${dateParts.time}`,
      operationalDate: dateParts.date, operationalTime: dateParts.time, timestampLabel,
      customerName: stop.presentation?.customerName || 'Unknown customer',
      customerLocation: stop.presentation?.address || 'Unknown location',
      driverName: driver ? `${driver.firstName || ''} ${driver.lastName || ''}`.trim() || driver.id : route?.driverId || 'Driver pending',
      driverMeta: vehicle ? `${vehicle.make || ''} ${vehicle.model || ''}`.trim() || vehicle.id : route?.vehicleId || 'Vehicle pending',
      routeLabel: route?.id || stop.routeId, stopNumber: Number(stop.stopSequence || index + 1), jobLabel: stop.jobId,
      route, stop, validation: status.validation, recipientName: 'Unknown', recipientTitle: 'Unknown',
    };
  });
}
