import { ConflictException } from '@nestjs/common';
import { EntityManager, In, IsNull, LessThan, MoreThan, type FindOptionsWhere } from 'typeorm';
import { Route, RouteStatus } from '../dispatch/entities/route.entity';
import { Shift } from '../drivers/entities/shift.entity';

export type ResourceReservation = {
  driverId: string | null;
  vehicleId: string | null;
  start: number;
  end: number;
};

/** UTC instants, with an exclusive release at the recorded return to depot. */
export function bookingsConflict(a: ResourceReservation, b: ResourceReservation): boolean {
  return ((a.driverId !== null && a.driverId === b.driverId) ||
    (a.vehicleId !== null && a.vehicleId === b.vehicleId)) && a.start < b.end && b.start < a.end;
}

export function routeReservation(route: Route): ResourceReservation {
  const departure = route.status === RouteStatus.IN_PROGRESS && route.actualStart
    ? route.actualStart : route.plannedStart;
  const start = departure ? new Date(departure).getTime() : undefined;
  const seconds = route.routeData?.solvedDurationSeconds;
  const minutes = Number(route.totalDurationMinutes);
  // New plans persist the exact elapsed duration, including the return leg.
  // Older planning runs rounded to whole minutes. Allow for the rounding
  // error rather than releasing the driver or truck before the actual return.
  const knownSeconds = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0;
  const roundedPlan = route.routeData?.routePlanId && !knownSeconds;
  // The legacy v2 adapter may round seconds to two decimal minutes. Without
  // the source seconds, never release early at a fractional-second boundary.
  const upperMs = Number.isFinite(minutes) && minutes > 0
    ? Math.ceil(minutes * 60) * 1000 + (roundedPlan ? 30_000 : 0) : Infinity;
  const durationMs = knownSeconds && Math.round(seconds / 60) === minutes ? seconds * 1000 : upperMs;
  const validStart = Number.isFinite(start);
  return {driverId: route.driverId ?? null, vehicleId: route.vehicleId ?? null,
    start: validStart ? start! : -Infinity, end: validStart ? start! + durationMs : Infinity};
}

/** Scope to this fleet's nonterminal, committed runs sharing either resource.
 * A missing time on a committed run is not evidence its resource is free. */
export async function activeRouteReservations(manager: EntityManager, organizationId: string, driverIds: string[], vehicleIds: string[], excludeRouteId?: string) {
  const status = In([RouteStatus.ASSIGNED, RouteStatus.IN_PROGRESS]);
  const where = [
    ...(driverIds.length ? [{organizationId, status, driverId: In(driverIds)}] : []),
    ...(vehicleIds.length ? [{organizationId, status, vehicleId: In(vehicleIds)}] : []),
  ];
  if (!where.length) return [];
  const routes = await manager.getRepository(Route).find({where,
    select: {id: true, status:true, driverId: true, vehicleId: true, plannedStart: true, actualStart: true, totalDurationMinutes: true, routeData: true}});
  return routes.filter(row => !excludeRouteId || row.id !== excludeRouteId)
    .map(row=>({...routeReservation(row), inProgress:row.status === RouteStatus.IN_PROGRESS}));
}

/** Caller holds the tenant organization FOR UPDATE, before locking the route.
 * Pass the proposed assignment/times, not stale fields from the preflight. */
export async function assertRouteResourcesAvailable(manager: EntityManager, route: Route, transition?: 'start') {
  const org = route.organizationId;
  if (!org) throw new ConflictException('Organization scope required to verify route availability');
  const target = routeReservation(route);
  const live = route.status === RouteStatus.IN_PROGRESS;
  // Never initiate a run with an unknown return. An already-running legacy
  // route can still be rerouted, but reserves its resources conservatively.
  if (transition === 'start' && (!live || !route.actualStart || !Number.isFinite(new Date(target.end).getTime()))) {
    throw new ConflictException({code:'ROUTE_DURATION_REQUIRED',message:'Reoptimize before starting: a verified return time is required.'});
  }
  // Recheck the original booking as well as the actual departure. In particular,
  // starting entirely outside the planned shift must not make that shift disappear.
  const planned = live && route.plannedStart
    ? routeReservation({...route, status:RouteStatus.ASSIGNED}) : target;
  const windows = planned.start === target.start ? [target] : [target, planned];
  const runs = await activeRouteReservations(manager, org, target.driverId ? [target.driverId] : [],
    target.vehicleId ? [target.vehicleId] : [], route.id);
  if (runs.some(r => windows.some(window => bookingsConflict(r, window)) || (live && r.inProgress))) {
    throw new ConflictException({code:'RESOURCE_ALREADY_BOOKED',message:'Driver or vehicle is already booked during this route.'});
  }
  // An unbound shift belongs to the driver; a bound shift must belong wholly
  // to this fleet. Never use an unrelated tenant's roster as evidence.
  const scopes: FindOptionsWhere<Shift>[] = [];
  if (target.driverId) scopes.push({driver:{organizationId:org}, driverId:target.driverId, vehicleId:IsNull()},
    {driver:{organizationId:org}, driverId:target.driverId, vehicle:{organizationId:org}});
  if (target.vehicleId) scopes.push({driver:{organizationId:org},vehicle:{organizationId:org},vehicleId:target.vehicleId});
  if (!scopes.length) return;
  const where: FindOptionsWhere<Shift>[] = [];
  for (const window of windows) {
    const bounds: FindOptionsWhere<Shift> = {status:In(['scheduled','in_progress'])};
    if (Number.isFinite(window.end)) bounds.scheduledStart = LessThan(new Date(window.end));
    if (Number.isFinite(window.start)) bounds.scheduledEnd = MoreThan(new Date(window.start));
    where.push(...scopes.map(scope => ({...scope, ...bounds})));
  }
  // When actually starting, an unclosed shift can still hold the truck
  // with a different driver (or the driver with a different truck).
  if (live) {
    where.push(...scopes.map(scope => ({...scope, status:'in_progress' as const})));
  }
  const shifts = await manager.getRepository(Shift).find({where,select:{driverId:true,vehicleId:true,scheduledStart:true,scheduledEnd:true}});
  if (shifts.some(s => s.driverId !== target.driverId || (s.vehicleId && s.vehicleId !== target.vehicleId) ||
    windows.some(window => !(s.scheduledStart.getTime() <= window.start && window.end <= s.scheduledEnd.getTime())))) {
    throw new ConflictException({code:'SHIFT_RESERVATION_CONFLICT',message:'This route conflicts with a scheduled driver or vehicle shift.'});
  }
}
