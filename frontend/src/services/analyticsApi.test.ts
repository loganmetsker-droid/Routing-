import { describe, expect, it } from 'vitest';
import { normalizeOverview } from './analyticsApi';

describe('report observations and JSON export', () => {
  it('reads the API list envelope without losing or mixing the two status series', () => {
    const routes = [{ status: 'completed', count: 1 }];
    const exceptions = [{ status: 'OPEN', count: 2 }];
    const report = normalizeOverview({ items: routes, total: 1, exceptionStatusBreakdown: exceptions });
    expect(report.routeStatusBreakdown).toEqual(routes);
    expect(report.exceptionStatusBreakdown).toEqual(exceptions);
    expect(normalizeOverview({ items: exceptions, total: 1, routeStatusBreakdown: routes }).routeStatusBreakdown).toEqual(routes);
    expect(normalizeOverview({ items: exceptions, total: 1, routeStatusBreakdown: [] }).routeStatusBreakdown).toEqual([]);
    expect(normalizeOverview({ items: exceptions, total: 1 }).routeStatusBreakdown).toEqual([]);
  });

  it('keeps zero performance separate from zero eligible observations', () => {
    const report = normalizeOverview({
      serviceLevel: { timedStops: 4, onTimeRate: 0, proofScopeStops: 0, proofCaptureRate: 0, exceptionRate: 0 },
      operations: { totalRouteRuns: 3 },
    });
    expect(JSON.parse(JSON.stringify(report)).serviceLevel).toMatchObject({
      onTimeRate: 0, proofCaptureRate: null, exceptionRate: 0, timedStops: 4, proofScopeStops: 0,
    });
  });

  it('does not infer an arrival or proof sample from completed work', () => {
    const report = normalizeOverview({
      workload: { servicedStops: 3 },
      serviceLevel: { onTimeRate: 0, proofCaptureRate: 0, exceptionRate: 0 },
    });
    expect(report.serviceLevel).toMatchObject({ onTimeRate: null, proofCaptureRate: null, exceptionRate: null });
  });

  it('retains measured rates without filling gaps in partial responses', () => {
    const report = normalizeOverview({
      serviceLevel: { timedStops: 3, proofScopeStops: 2, proofCaptureRate: 50, exceptionRate: 125 },
      operations: { totalRouteRuns: 4 },
    });
    expect(report.serviceLevel).toMatchObject({ onTimeRate: null, proofCaptureRate: 50, exceptionRate: 125 });
  });
});
