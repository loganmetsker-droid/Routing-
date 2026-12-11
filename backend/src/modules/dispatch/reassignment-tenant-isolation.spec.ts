import { describe, expect, it, vi } from 'vitest';
import { RouteRunsService } from './route-runs.service';

describe('Reassignment ownership', () => {
  for (const foreign of ['driver', 'vehicle', 'implicitVehicle', 'none']) {
    it(`validates all references before writing (${foreign})`, async () => {
      const route = {
        id: 'route', organizationId: 'org-a', driverId: null, vehicleId: 'vehicle',
        routeData: {
          data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
          planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
        },
      };
      const routes = { save: vi.fn(async (value) => value) };
      const assignments = { create: (value: any) => value, save: vi.fn() };
      const service = Object.assign(Object.create(RouteRunsService.prototype), {
        getAccessibleRoute: async () => route, routes, routeAssignments: assignments,
        transitionActiveRoute: async (_id: string, _actor: any, transition: any) => {
          await transition(route, { getRepository: (entity: {name: string}) => {
            if (entity.name === 'Driver') return service.drivers;
            if (entity.name === 'Vehicle') return service.vehicles;
            if (entity.name === 'Route' || entity.name === 'Shift') return {find: async () => []};
            return assignments;
          } });
          await routes.save(route);
          return { route, serviceAccessVersion: 0 };
        },
        drivers: { findOne: vi.fn(async ({ where }) => {
          expect(where.organizationId).toBe('org-a');
          return foreign === 'driver' ? null : { id: 'driver', currentVehicleId: foreign === 'implicitVehicle' ? 'foreign' : 'vehicle' };
        }) },
        vehicles: { findOne: vi.fn(async ({ where }) => {
          expect(where.organizationId).toBe('org-a');
          return foreign === 'vehicle' || where.id === 'foreign' ? null : { id: 'vehicle' };
        }) },
      });
      const result = service.reassign('route', { driverId: 'driver' }, { organizationId: 'org-a' });
      if (foreign === 'none') {
        await expect(result).resolves.toMatchObject({ ok: true });
        expect(routes.save).toHaveBeenCalled();
      } else {
        await expect(result).rejects.toThrow('unavailable to this organization');
        expect(routes.save).not.toHaveBeenCalled();
        expect(assignments.save).not.toHaveBeenCalled();
        expect(route.driverId).toBeNull();
      }
    });
  }
});
