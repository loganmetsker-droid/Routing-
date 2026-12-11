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
  const start = route.plannedStart ? new Date(route.plannedStart).getTime() : undefined;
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
    select: {id: true, status:true, driverId: true, vehicleId: true, plannedStart: true, totalDurationMinutes: true, routeData: true}});
  return routes.filter(row => !excludeRouteId || row.id !== excludeRouteId)
    .map(row=>({...routeReservation(row), inProgress:row.status === RouteStatus.IN_PROGRESS}));
}

/** Caller holds the tenant organization FOR UPDATE, before locking the route.
 * Pass the proposed assignment/times, not stale fields from the preflight. */
export async function assertRouteResourcesAvailable(manager: EntityManager, route: Route) {
  const org = route.organizationId;
  if (!org) throw new ConflictException('Organization scope required to verify route availability');
  const target = routeReservation(route);
  const runs = await activeRouteReservations(manager, org, target.driverId ? [target.driverId] : [],
    target.vehicleId ? [target.vehicleId] : [], route.id);
  if (runs.some(r => bookingsConflict(r, target) || (route.status === RouteStatus.IN_PROGRESS && r.inProgress))) {
    throw new ConflictException({code:'RESOURCE_ALREADY_BOOKED',message:'Driver or vehicle is already booked during this route.'});
  }
  const bounds: FindOptionsWhere<Shift> = {status:In(['scheduled','in_progress'])};
  if (Number.isFinite(target.end)) bounds.scheduledStart = LessThan(new Date(target.end));
  if (Number.isFinite(target.start)) bounds.scheduledEnd = MoreThan(new Date(target.start));
  // An unbound shift belongs to the driver; a bound shift must belong wholly
  // to this fleet. Never use an unrelated tenant's roster as evidence.
  const where: FindOptionsWhere<Shift>[] = [];
  if (target.driverId) where.push({...bounds, driver:{organizationId:org}, driverId:target.driverId, vehicleId:IsNull()},
    {...bounds, driver:{organizationId:org}, driverId:target.driverId, vehicle:{organizationId:org}});
  if (target.vehicleId) where.push({...bounds, driver:{organizationId:org},vehicle:{organizationId:org},vehicleId:target.vehicleId});
  if (!where.length) return;
  // When actually starting, an unclosed shift can still hold the truck
  // with a different driver (or the driver with a different truck).
  if (route.status === RouteStatus.IN_PROGRESS) {
    where.push(...where.map(({scheduledStart: _start, scheduledEnd: _end, ...scope}) =>
      ({...scope, status:'in_progress' as const})));
  }
  const shifts = await manager.getRepository(Shift).find({where,select:{driverId:true,vehicleId:true,scheduledStart:true,scheduledEnd:true}});
  if (shifts.some(s => s.driverId !== target.driverId || (s.vehicleId && s.vehicleId !== target.vehicleId) ||
    !(s.scheduledStart.getTime() <= target.start && target.end <= s.scheduledEnd.getTime()))) {
    throw new ConflictException({code:'SHIFT_RESERVATION_CONFLICT',message:'This route conflicts with a scheduled driver or vehicle shift.'});
  }
}
