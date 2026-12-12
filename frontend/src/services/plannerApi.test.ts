import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));

vi.mock('./api.preview', () => ({
  isPreview: () => false,
  previewState: {
    jobs: [],
    routes: [],
    vehicles: [],
    drivers: [],
  },
}));

vi.mock('./api.session', () => ({ apiFetch }));

import {
  batchMoveRoutePlanStops,
  buildPreviewDriverFamiliarityResponse,
  freshlyCheckedPublishReadiness,
  getPlanner,
  getRoutePlanPublishReadiness,
  publishRoutePlan,
  getRoutePlanDriverFamiliarity,
  insertJobIntoRoutePlan,
} from './plannerApi';

describe('plannerApi planning mutation contracts', () => {
  beforeEach(() => {
    apiFetch.mockReset();
  });

  const clearReadiness = { ok: true, routePlanId: 'plan-1', ready: true, items: [],
    total: 0, blockingBlockers: [], decisions: [], summary: { blockerCount: 0, blockingCount: 0, acceptedRiskCount: 0 } };
  const blocker = { code: 'OPTIMIZER_PROVENANCE_UNVERIFIED', message: 'Road-network evidence is required.',
    severity: 'blocking', canAcceptRisk: false };
  const reply = (data: unknown) => apiFetch.mockResolvedValue(new Response(JSON.stringify({ data })));

  it('keeps the complete backend blocker inventory including non-overridable and accepted decisions', async () => {
    const acceptedDecision = { id: 'decision-1', decision: 'accepted_risk', blockerCode: 'ROUTE_GROUP_WARNING',
      reason: 'Known synthetic condition.', actorId: 'operator-1', createdAt: '2026-12-10T00:00:00Z' };
    const accepted = { code: 'ROUTE_GROUP_WARNING', message: 'Group warning.', severity: 'blocking', canAcceptRisk: true, acceptedDecision };
    reply({ ...clearReadiness, ready: false, items: [blocker, accepted], total: 2, blockingBlockers: [blocker],
      decisions: [acceptedDecision], summary: { blockerCount: 2, blockingCount: 1, acceptedRiskCount: 1 } });
    const result = await getRoutePlanPublishReadiness('plan-1');
    expect(result.blockers).toEqual([blocker, accepted]);
    expect(result.blockingBlockers).toEqual([blocker]);
    expect(result.ready).toBe(false);
    reply({ ...clearReadiness, items: [accepted], total: 1, decisions: [acceptedDecision],
      summary: { blockerCount: 1, blockingCount: 0, acceptedRiskCount: 1 } });
    expect((await getRoutePlanPublishReadiness('plan-1')).ready).toBe(true);
  });

  it.each([
    { ready: 'false' }, { items: undefined }, { ok: false }, { routePlanId: 'different-plan' },
    { blockingBlockers: undefined }, { summary: null }, { items: [blocker] },
    { ready: true, items: [blocker], blockingBlockers: [blocker], summary: { blockerCount: 1, blockingCount: 1, acceptedRiskCount: 0 } },
  ])('rejects an incomplete, mismatched or contradictory assessment: %j', async (override) => {
    reply({ ...clearReadiness, ...override });
    await expect(getRoutePlanPublishReadiness('plan-1')).rejects.toThrow(/could not be verified/i);
  });

  it('requires a fresh successful refetch for the exact plan, even if cached data was ready', async () => {
    reply(clearReadiness);
    const data = await getRoutePlanPublishReadiness('plan-1');
    expect(freshlyCheckedPublishReadiness('plan-1', { data, isError: false }).ready).toBe(true);
    expect(() => freshlyCheckedPublishReadiness('plan-1', { data, isError: true })).toThrow(/could not be verified/i);
    expect(() => freshlyCheckedPublishReadiness('plan-1', { isError: false })).toThrow(/could not be verified/i);
    expect(() => freshlyCheckedPublishReadiness('different-plan', { data, isError: false })).toThrow(/could not be verified/i);
  });

  it('reads real driver-familiarity list envelopes without turning missing history into a recommendation', async () => {
    const row = { groupId: 'group-1', locatedStopCount: 2, status: 'insufficient_driver_history',
      recommendedDriverId: null, candidates: [] };
    const metadata = { ok: true, source: 'completed_route_history', routePlanId: 'plan-1', serviceDate: '2030-01-02',
      lookbackDays: 90, radiusKm: 2, thresholds: { minimumCompletedRoutes: 2, minimumServicedStops: 5 },
      history: { completedRouteCount: 0, servicedLocatedStopCount: 0, routeLimitReached: false } };
    reply({ ...metadata, items: [row], total: 1 });
    expect((await getRoutePlanDriverFamiliarity('plan-1')).recommendations).toEqual([row]);
    reply({ ...metadata, items: [], total: 0 });
    expect((await getRoutePlanDriverFamiliarity('plan-1')).recommendations).toEqual([]);
    reply(metadata);
    await expect(getRoutePlanDriverFamiliarity('plan-1')).rejects.toThrow(/could not be verified/i);
    reply({ ...metadata, items: [row], routePlanId: 'other' });
    await expect(getRoutePlanDriverFamiliarity('plan-1')).rejects.toThrow(/could not be verified/i);
  });

  it('normalizes a backend-published plan for the workspace', async () => {
    apiFetch.mockResolvedValue(new Response(JSON.stringify({
      routePlan: { id: 'plan-1', serviceDate: '2026-08-04', status: 'PUBLISHED', objective: 'balanced' },
      groups: [],
      stops: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const result = await getPlanner('2026-08-04');

    expect(result.plan?.status).toBe('published');
  });

  it('reads a confirmed publish from the production API response envelope', async () => {
    apiFetch.mockResolvedValue(new Response(JSON.stringify({
      data: {
        ok: true,
        routePlan: { id: 'plan-1', serviceDate: '2026-08-04', status: 'PUBLISHED', objective: 'balanced' },
        items: [{ id: 'route-1' }],
        total: 1,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const result = await publishRoutePlan('plan-1');

    expect(result).toMatchObject({ ok: true, routePlan: { id: 'plan-1', status: 'PUBLISHED' }, routeRuns: [{ id: 'route-1' }] });
  });

  it('posts a job insertion to the selected route-plan group', async () => {
    apiFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          routePlan: {
            id: 'plan-1',
            serviceDate: '2026-08-04',
            status: 'DRAFT',
            objective: 'balanced',
          },
          groups: [{ id: 'group-1', routePlanId: 'plan-1', groupIndex: 1, label: 'Route 1' }],
          stops: [],
          unassignedJobs: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const result = await insertJobIntoRoutePlan('plan-1', 'group-1', {
      jobId: 'job-1',
      targetSequence: 4,
    });

    expect(apiFetch).toHaveBeenCalledWith(
      '/api/route-plans/plan-1/groups/group-1/insert-job',
      {
        method: 'POST',
        body: JSON.stringify({ jobId: 'job-1', targetSequence: 4 }),
      },
    );
    expect(result.plan).toMatchObject({ id: 'plan-1', status: 'draft' });
    expect(result.groups).toHaveLength(1);
  });

  it('posts selected stops to the batch-move route-plan endpoint', async () => {
    apiFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          routePlan: {
            id: 'plan-1',
            serviceDate: '2026-08-04',
            status: 'DRAFT',
            objective: 'balanced',
          },
          groups: [{ id: 'group-2', routePlanId: 'plan-1', groupIndex: 2, label: 'Route 2' }],
          stops: [],
          unassignedJobs: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const result = await batchMoveRoutePlanStops('plan-1', {
      stopIds: ['stop-1', 'stop-2'],
      targetGroupId: 'group-2',
      targetSequence: 3,
    });

    expect(apiFetch).toHaveBeenCalledWith(
      '/api/route-plans/plan-1/stops/batch-move',
      {
        method: 'POST',
        body: JSON.stringify({
          stopIds: ['stop-1', 'stop-2'],
          targetGroupId: 'group-2',
          targetSequence: 3,
        }),
      },
    );
    expect(result.plan).toMatchObject({ id: 'plan-1', status: 'draft' });
    expect(result.groups[0]?.id).toBe('group-2');
  });

  it('loads evidence-backed driver familiarity for a route plan', async () => {
    apiFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          source: 'completed_route_history',
          routePlanId: 'plan-1',
          serviceDate: '2026-08-04',
          lookbackDays: 365,
          radiusKm: 2,
          thresholds: { minimumCompletedRoutes: 2, minimumServicedStops: 5 },
          history: { completedRouteCount: 8, servicedLocatedStopCount: 42, routeLimitReached: false },
          recommendations: [{
            groupId: 'group-1',
            locatedStopCount: 10,
            status: 'supported',
            recommendedDriverId: 'driver-1',
            candidates: [],
          }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const result = await getRoutePlanDriverFamiliarity('plan-1');

    expect(apiFetch).toHaveBeenCalledWith('/api/route-plans/plan-1/driver-familiarity');
    expect(result).toMatchObject({
      source: 'completed_route_history',
      radiusKm: 2,
      recommendations: [{ recommendedDriverId: 'driver-1' }],
    });
  });

  it('builds preview familiarity from the active route-day groups and drivers', () => {
    const result = buildPreviewDriverFamiliarityResponse('dense-plan', {
      serviceDate: '2026-06-03',
      groups: [{ id: 'dense-route-1' }, { id: 'dense-route-2' }],
      stops: Array.from({ length: 10 }, () => ({
        routePlanGroupId: 'dense-route-1',
      })),
      driverIds: ['dense-driver-1', 'dense-driver-2'],
    });

    expect(result.recommendations[0]).toMatchObject({
      groupId: 'dense-route-1',
      status: 'supported',
      recommendedDriverId: 'dense-driver-2',
      locatedStopCount: 10,
    });
    expect(result.recommendations[0]?.candidates).toContainEqual(
      expect.objectContaining({
        driverId: 'dense-driver-2',
        eligible: true,
        bars: 3,
      }),
    );
  });
});
