import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { DispatchService } from '../../modules/dispatch/dispatch.service';
import { PlanningService } from '../../modules/planning/planning.service';

const organizationId = '11111111-1111-4111-8111-111111111111';
const request = { plan_date: '2026-05-10T12:00:00Z', objective: 'distance', vehicles: [{ id: 'v' }], stops: [{ id: 's' }] };
const response = { data: { routes: [], unassigned_stop_ids: [] } };
const config = {
  get: (key: string) => ({
    ROUTING_SERVICE_URL: 'http://routing-service.test',
    ROUTING_SERVICE_INTERNAL_TOKEN: 'synthetic-token',
  })[key],
};

describe('backend optimizer tenant identity', () => {
  it('sends the scoped organization for global and single-route optimization', async () => {
    const post = vi.fn(() => of(response));
    const optimizerState = { markSuccess: vi.fn(async () => undefined) };
    const service = new DispatchService(
      {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, { post } as any, config as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      optimizerState as any,
    );

    await (service as any).callOptimizerV2(request, organizationId);

    expect(post).toHaveBeenCalledWith(
      'http://routing-service.test/optimize', request,
      expect.objectContaining({
        headers: {
          'x-routing-service-token': 'synthetic-token',
          'x-trovan-organization-id': organizationId,
        },
      }),
    );
  });

  it('sends the route plan organization to the optimizer', async () => {
    const post = vi.fn(() => of(response));
    const service = new PlanningService(
      {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, { post } as any, config as any,
      {} as any,
    );

    await (service as any).callPlannerOptimizer(request, organizationId);

    expect(post).toHaveBeenCalledWith(
      'http://routing-service.test/optimize', request,
      expect.objectContaining({
        headers: {
          'x-routing-service-token': 'synthetic-token',
          'x-trovan-organization-id': organizationId,
        },
      }),
    );
  });

  it('derives the outbound tenant from the scoped vehicle on the real single-route path', async () => {
    const post = vi.fn(() => of({ data: {
      ...response.data,
      routes: [{ vehicle_id: 'v', ordered_stops: [{ stop_id: 's', sequence: 1 }] }],
      provenance: { fallback_used: false },
    } }));
    const service = new DispatchService(
      {} as any,
      { findOne: vi.fn(async () => ({ id: 'v', organizationId })) } as any,
      { find: vi.fn(async () => []) } as any,
      { findByIds: vi.fn(async () => [{ id: 's', organizationId }]) } as any,
      {} as any, {} as any, {} as any,
      { post } as any, config as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      { markSuccess: vi.fn(async () => undefined) } as any,
    );
    (service as any).buildOptimizeRequest = vi.fn(() => request);
    (service as any).mapOptimizeRouteToLegacy = vi.fn(() => ({
      route: [{ job_id: 's' }], total_distance_km: 1,
      total_duration_minutes: 2, num_jobs: 1, vehicle_start_location: {},
      optimization_status: 'optimized', data_quality: 'live',
      warnings: [], dropped_jobs: [], planner_diagnostics: {},
    }));

    const result = await service.callRoutingService('v', ['s']);

    expect(result.success).toBe(true);
    expect(post).toHaveBeenCalledWith(
      'http://routing-service.test/optimize', request,
      expect.objectContaining({
        headers: {
          'x-routing-service-token': 'synthetic-token',
          'x-trovan-organization-id': organizationId,
        },
      }),
    );
  });

  it('rejects an oversized matrix before calling the Python service', async () => {
    const post = vi.fn(() => of(response));
    const service = new PlanningService(
      {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, { post } as any, config as any,
      {} as any,
    );
    const oversized = {
      ...request,
      vehicles: Array.from({ length: 20 }, (_, index) => ({ id: `v-${index}` })),
      stops: Array.from({ length: 61 }, (_, index) => ({ id: `s-${index}` })),
    };

    await expect((service as any).callPlannerOptimizer(oversized, organizationId))
      .rejects.toThrow(/OPTIMIZER_BUDGET_EXCEEDED/);
    expect(post).not.toHaveBeenCalled();
  });
});
