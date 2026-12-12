import { describe, it, expect } from 'vitest';
import { fleetMapSnapshot } from './fleetMapSnapshot';
import type { OpsMapRoute } from '../../features/dispatch/utils/opsMapData';

const vehicle = { id: 'van', licensePlate: 'VAN', make: '', model: '', currentLocation: { lat: 39, lng: -104 } };
const route: OpsMapRoute = { id: 'one', vehicle, jobCount: 0, color: '#17616c', status: 'assigned' };
const report = { vehicleId: vehicle.id, latitude: 41, longitude: -104, timestamp: '2026-12-10T10:00:00Z' };
describe('fleet map snapshots', () => {
  it('shows a truck only where a valid report actually placed it', () => {
    expect(fleetMapSnapshot([route], []).allRoutes[0].vehicle?.currentLocation).toBeUndefined();
    const fresh = fleetMapSnapshot([route], [report, { ...report, latitude: 40, timestamp: '2026-01-01T00:00:00Z' }]);
    expect(fresh.allRoutes[0].vehicle?.currentLocation).toEqual({ lat: 41, lng: -104, timestamp: report.timestamp });
    expect(fresh.standalone).toHaveLength(0);
    expect(fleetMapSnapshot([route], [{ ...report, latitude: 91 }]).reportCount).toBe(0);
  });
  it('does not pin one truck to both possible assignments or to a completed route', () => {
    const ambiguous = fleetMapSnapshot([route, { ...route, id: 'two' }], [report]);
    expect(ambiguous.allRoutes.every(item => !item.vehicle?.currentLocation)).toBe(true);
    expect(ambiguous.standalone).toHaveLength(1);
    expect(ambiguous.standalone[0]).toMatchObject({ id: 'van', routeAssignments: [
      { id: 'one', status: 'assigned' }, { id: 'two', status: 'assigned' },
    ] });
    const unlinked = fleetMapSnapshot([], [{ ...report, accuracyMeters: 12 }]);
    expect(unlinked.standalone[0].currentLocation?.accuracyMeters).toBe(12);
    expect(unlinked.standalone[0].routeAssignments).toEqual([]);
    const active = fleetMapSnapshot([route, { ...route, status: 'completed', id: 'old' }], [report]);
    expect(active.allRoutes.map(item => item.vehicle?.currentLocation?.lat)).toEqual([41, undefined]);
  });
});
