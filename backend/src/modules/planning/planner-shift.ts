import type { Shift } from '../drivers/entities/shift.entity';
import type { OptimizeRouteOutput } from '../dispatch/dto/routing-service.dto';

export type ShiftRow = Pick<Shift, 'id' | 'driverId' | 'vehicleId' | 'status' | 'scheduledStart' | 'scheduledEnd'>;
export type FleetDay = {
  serviceTimezone: string;
  defaultStart: number;
  hasRoster: boolean;
  byDriver: Map<string, ShiftRow[]>;
  reservedDrivers: Map<string, ShiftRow[]>;
  reservedVehicles: Map<string, ShiftRow[]>;
};
export type LaneShift = { vehicleId: string; driverId: string | null; shiftId: string | null; serviceTimezone: string; start: string; end: string };

/** Resolve the existing 08:00 default in the fleet's IANA zone, never the server's.
 * Require an exact civil-time round trip (e.g. reject a calendar date skipped by a zone).
 * Scheduled shifts themselves carry absolute instants, including across DST transitions. */
export function fleetDay(serviceDate: string, timeZone: string, shifts: ShiftRow[], neighbouring: ShiftRow[] = []): FleetDay {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate) || !timeZone) throw new Error('Fleet service date and timezone are required.');
  const target = Date.parse(serviceDate + 'T08:00:00Z');
  if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 10) !== serviceDate) throw new Error('Invalid fleet service date.');
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  let instant = target;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
    const asUtc = Date.parse(p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second + 'Z');
    if (asUtc === target) {
      const day: FleetDay = {serviceTimezone: timeZone, defaultStart: instant, hasRoster: shifts.length > 0,
        byDriver: new Map(), reservedDrivers: new Map(), reservedVehicles: new Map()};
      reserve(day, [...shifts, ...neighbouring]);
      for (const shift of shifts) {
        if (shift.status !== 'scheduled' && shift.status !== 'in_progress') continue;
        const when = new Date(shift.scheduledStart).getTime();
        if (!Number.isFinite(when)) continue;
        const local = Object.fromEntries(formatter.formatToParts(when).map(part => [part.type, part.value]));
        if (local.year + '-' + local.month + '-' + local.day !== serviceDate) continue;
        append(day.byDriver, shift.driverId, shift);
      }
      return day;
    }
    instant += target - asUtc;
  }
  throw new Error('Fleet-local shift start does not exist on the service date.');
}

function append(map: Map<string, ShiftRow[]>, key: string, shift: ShiftRow) {
  const rows = map.get(key);
  if (rows) rows.push(shift);
  else map.set(key, [shift]);
}

// Roster membership answers "who starts on this service date?". Reservations
// answer "who is occupied at this instant?", independently for each resource.
export function reserve(day: FleetDay, shifts: ShiftRow[]) {
  for (const shift of shifts) {
    if (shift.status !== 'scheduled' && shift.status !== 'in_progress') continue;
    append(day.reservedDrivers, shift.driverId, shift);
    if (shift.vehicleId) append(day.reservedVehicles, shift.vehicleId, shift);
  }
}

/** A roster on this service date is authoritative; never fill its holes with the default.
 * The solver has one continuous shift per vehicle. Split or conflicting shifts must be
 * reconciled rather than spanning a break or assigning a second driver's availability. */
export function laneShift(day: FleetDay, vehicleId: string, driverId: string | null, maxMinutes: number): LaneShift | null {
  let start = day.defaultStart;
  let minutes = Math.floor(maxMinutes);
  if (!Number.isSafeInteger(minutes) || minutes < 1) return null;
  let shiftId: string | null = null;
  if (day.hasRoster) {
    const driverShifts = (driverId && day.byDriver.get(driverId)) || [];
    if (!driverShifts.length) return null;
    const ordered = [...driverShifts].sort((a,b) => +new Date(a.scheduledStart) - +new Date(b.scheduledStart));
    // A single solver lane can use one of two touching shifts, never both
    // as a longer duty period. Split or overlapping duties need review.
    if (ordered.slice(1).some((s,i) => +new Date(ordered[i].scheduledEnd) !== +new Date(s.scheduledStart))) return null;
    const shift = ordered.find(s => !s.vehicleId || s.vehicleId === vehicleId);
    if (!shift) return null;
    if (shift.vehicleId && shift.vehicleId !== vehicleId) return null;
    start = new Date(shift.scheduledStart).getTime();
    const end = new Date(shift.scheduledEnd).getTime();
    // Optimizer uses whole seconds; never round start earlier or end later.
    start = Math.ceil(start / 1000) * 1000;
    minutes = Math.min(minutes, Math.floor((end - start) / 60000));
    if (!Number.isSafeInteger(minutes) || minutes < 1) return null;
    shiftId = shift.id;
  }
  let end = start + minutes * 60000;
  const occupied = [...(day.reservedDrivers.get(driverId ?? '') ?? []), ...(day.reservedVehicles.get(vehicleId) ?? [])]
    .filter(row => row.id !== shiftId)
    .map(row => [new Date(row.scheduledStart).getTime(), new Date(row.scheduledEnd).getTime()]);
  if (occupied.some(([a,b]) => !Number.isFinite(a) || !Number.isFinite(b) || a >= b)) return null;
  for (const [a,b] of occupied.sort(([left],[right]) => left-right)) {
    if (b <= start || a >= end) continue; // Half-open: another booking may start exactly at release.
    if (shiftId) return null;              // Never silently reschedule an explicit roster conflict.
    if (a <= start) start = Math.ceil(b / 1000) * 1000;
    else end = Math.floor(a / 1000) * 1000;
    if (end-start < 60000) return null;
  }
  // A fallback is the first continuous free part of the original work window.
  // Delaying departure must not move the end of the working day.
  end = start + Math.floor((end - start) / 60000) * 60000;
  return {vehicleId, driverId, shiftId, serviceTimezone: day.serviceTimezone,
    start: new Date(start).toISOString(), end: new Date(end).toISOString()};
}

export function verifySolvedShift(route: OptimizeRouteOutput, lane: LaneShift, epoch: number) {
  const start = Date.parse(lane.start);
  const latest = Date.parse(lane.end);
  const actualEnd = start + route.total_duration_s * 1000;
  // Do not silently trust an older optimizer that ignored a nonzero offset.
  if ((route.start_offset_seconds ?? 0) !== (start - epoch) / 1000 ||
      !Number.isSafeInteger(route.total_duration_s) || route.total_duration_s <= 0 || actualEnd > latest)
    throw new Error('Optimizer did not verify the scheduled vehicle shift and return time.');
  let previous = start;
  for (const stop of route.ordered_stops) {
    const eta = Date.parse(stop.eta ?? '');
    if (!Number.isFinite(eta) || eta < previous || eta > actualEnd)
      throw new Error('Optimizer stop arrival is outside the solved vehicle shift.');
    previous = eta;
  }
}
