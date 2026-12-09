import { describe, expect, it } from 'vitest';
import { hasVerifiedRoadNetworkRouteEvidence } from './route-quality';

describe('route operational evidence', () => {
  const directRoadNetwork = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };
  const publishedPlan = {
    optimizer_provenance: {
      type: 'OPTIMIZER_PROVENANCE', matrixMode: 'road_network', fallbackUsed: false,
    },
  };

  it.each([
    ['direct verified optimizer', directRoadNetwork],
    ['published plan with verified provenance', publishedPlan],
  ])('accepts %s', (_label, routeData) => {
    expect(hasVerifiedRoadNetworkRouteEvidence(routeData)).toBe(true);
  });

  it.each([
    ['missing legacy route data', null],
    ['empty legacy route data', {}],
    ['quality claims without matrix proof', { data_quality: 'live', optimization_status: 'optimized', is_fallback: false }],
    ['estimated direct matrix', {
      ...directRoadNetwork,
      planner_diagnostics: { provenance: { matrix_mode: 'estimated', fallback_used: false } },
    }],
    ['fallback direct matrix', { ...directRoadNetwork, is_fallback: true }],
    ['malformed planning proof', { optimizer_provenance: { matrixMode: 'road_network', fallbackUsed: false } }],
    ['conflicting malformed planning proof', { ...directRoadNetwork, optimizer_provenance: {
      matrixMode: 'road_network', fallbackUsed: false,
    } }],
    ['contradictory planning proof', { ...directRoadNetwork, optimizer_provenance: {
      type: 'OPTIMIZER_PROVENANCE', matrixMode: 'estimated', fallbackUsed: true,
    } }],
  ])('does not infer dispatchability from %s', (_label, routeData) => {
    expect(hasVerifiedRoadNetworkRouteEvidence(routeData)).toBe(false);
  });
});
