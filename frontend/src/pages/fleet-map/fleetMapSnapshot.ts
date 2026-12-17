import type { OpsMapRoute } from '../../features/dispatch/utils/opsMapData';
import { vehicleFix, type FleetMapVehicle } from '../../components/maps/fleetIdentity';
import type { TrackingVehicleLocation } from '../../services/api.types';

/** Join only confirmed assignments. Two possible routes must not produce two trucks. */
export function fleetMapSnapshot(plans: OpsMapRoute[], readings: TrackingVehicleLocation[]) {
  const reports = new Map<string, FleetMapVehicle>();
  for (const reading of readings) {
    const currentLocation = vehicleFix({ lat: reading.latitude, lng: reading.longitude,
      timestamp: reading.timestamp, accuracyMeters: reading.accuracyMeters });
    if (!reading.vehicleId || !currentLocation) continue;
    const existing = reports.get(reading.vehicleId)?.currentLocation?.timestamp;
    if (existing && (!currentLocation.timestamp || Date.parse(existing) >= Date.parse(currentLocation.timestamp))) continue;
    reports.set(reading.vehicleId, { id: reading.vehicleId, licensePlate: reading.vehicleInfo?.licensePlate || reading.vehicleId,
      make: reading.vehicleInfo?.make || '', model: reading.vehicleInfo?.model || '', currentLocation });
  }
  const compatible = new Set(plans.filter(route => route.vehicle &&
    !['completed', 'cancelled', 'canceled', 'archived'].includes(route.status.toLowerCase())));
  const assignments = new Map<string, Array<{ id: string; status: string }>>();
  for (const route of compatible) {
    const id = route.vehicle!.id;
    const candidates = assignments.get(id) || [];
    candidates.push({ id: route.id, status: route.status });
    assignments.set(id, candidates);
  }
  const linked = new Set<string>();
  const allRoutes = plans.map(route => {
    if (!route.vehicle) return route;
    const id = route.vehicle.id;
    const report = assignments.get(id)?.length === 1 && compatible.has(route) ? reports.get(id) : undefined;
    if (report) linked.add(id);
    return { ...route, vehicle: { ...route.vehicle, currentLocation: report?.currentLocation } };
  });
  const standalone = [...reports.values()].filter(point => !linked.has(point.id)).map(point => ({
    ...point, routeAssignments: assignments.get(point.id) || [],
  }));
  return { allRoutes, standalone, reportCount: reports.size };
}
