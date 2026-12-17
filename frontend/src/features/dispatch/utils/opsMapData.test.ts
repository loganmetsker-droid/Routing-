import { describe, expect, it } from 'vitest';
import { buildDispatchMapRoutes, buildPlannerMapRoutes } from './opsMapData';

const baseRoute = {
  id: 'route-1',
  vehicleId: 'vehicle-1',
  driverId: null,
  status: 'in_progress',
  workflowStatus: 'in_progress',
  jobIds: ['job-1'],
};

const baseJob = {
  id: 'job-1',
  customerName: 'Customer',
  deliveryAddress: '100 Main St',
  deliveryLocation: { lat: 39.75, lng: -104.99 },
  status: 'assigned',
};

describe('dispatch operations map data', () => {
  it('uses the real vehicle location for the live vehicle marker', () => {
    const [route] = buildDispatchMapRoutes({
      routes: [baseRoute],
      jobs: [baseJob],
      drivers: [],
      vehicles: [
        {
          id: 'vehicle-1',
          make: 'Ford',
          model: 'Transit',
          licensePlate: 'DEN-112',
          status: 'in_use',
          currentLocation: { lat: 39.71, lng: -105.01 },
        },
      ],
    });

    expect(route.vehicle?.currentLocation).toEqual({ lat: 39.71, lng: -105.01 });
    expect(route.vehicle?.currentLocation).not.toEqual(baseJob.deliveryLocation);
  });

  it('does not invent a live vehicle location from the first planned stop', () => {
    const [route] = buildDispatchMapRoutes({
      routes: [baseRoute],
      jobs: [baseJob],
      drivers: [],
      vehicles: [
        {
          id: 'vehicle-1',
          make: 'Ford',
          model: 'Transit',
          licensePlate: 'DEN-112',
          status: 'in_use',
        },
      ],
    });

    expect(route.stops?.[0]).toMatchObject(baseJob.deliveryLocation);
    expect(route.vehicle?.currentLocation).toBeUndefined();
  });

  it('never promotes a planner stop into a truck, and carries the planning color through publish', () => {
    const group = { id: 'group-north', routePlanId: 'plan', groupIndex: 0, label: 'North', vehicleId: 'vehicle-1' };
    const vehicle = { id: 'vehicle-1', make: 'Ford', model: 'Transit', licensePlate: 'Test', status: 'available' };
    const [planned] = buildPlannerMapRoutes({ groups: [group], stops: [
      { id: 'stop', routePlanId: 'plan', routePlanGroupId: group.id, jobId: baseJob.id, jobStopId: 'delivery', stopSequence: 1, isLocked: false },
    ], jobs: [baseJob], vehicles: [vehicle], drivers: [] });
    expect(planned.vehicle?.currentLocation).toBeUndefined();
    expect(planned.stops).toHaveLength(1);
    expect(planned.polyline?.kind).toBe('sequence');
    const [published] = buildDispatchMapRoutes({ routes: [{ ...baseRoute, routeData: { routePlanGroupId: group.id } }], jobs: [], vehicles: [], drivers: [] });
    expect(published.color).toBe(planned.color);
  });
  it('does not interpolate across corrupt road geometry or accept out-of-range reports', () => {
    const [route] = buildDispatchMapRoutes({ routes: [{ ...baseRoute, polyline: { coordinates: [[1,2], [null,4], [5,6]] } }],
      vehicles: [{ id: 'vehicle-1', make: 'Ford', model: 'Transit', status: 'available', currentLocation: { lat: 300, lng: 5 } }], drivers: [], jobs: [baseJob] });
    expect(route.polyline).toBeNull();
    expect(route.vehicle?.currentLocation).toBeUndefined();
    expect(route.stops).toHaveLength(1);
  });
});
