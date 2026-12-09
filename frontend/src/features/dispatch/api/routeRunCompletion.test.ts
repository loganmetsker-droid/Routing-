import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('window', {
    location: { hostname: '127.0.0.1', search: '' },
    __TROVAN_LOCAL_DEMO_PREVIEW__: true,
  } as unknown as Window & typeof globalThis);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('preview route completion outcome', () => {
  it('refuses to complete an in-progress route while any stop is unresolved', async () => {
    const { previewState } = await import('../../../services/api.preview');
    const { completeRouteRun, getRouteRunDetail } = await import('./routeRunsApi');
    const route = previewState.routes.find((item) => item.id === 'route-alpha-001');
    if (!route) throw new Error('Expected preview route');
    route.status = 'in_progress';
    route.workflowStatus = 'in_progress';
    expect((await getRouteRunDetail(route.id)).stops).toHaveLength(2);

    await expect(completeRouteRun(route.id)).rejects.toThrow('Route cannot be completed');
    expect(route.status).toBe('in_progress');
    expect(route.completedAt).toBeFalsy();
  });

  it('completes after serviced stops have recorded departure and drawable required proof', async () => {
    const { previewState } = await import('../../../services/api.preview');
    const api = await import('./routeRunsApi');
    const route = previewState.routes.find((item) => item.id === 'route-alpha-001');
    if (!route) throw new Error('Expected preview route');
    route.status = 'in_progress';
    route.workflowStatus = 'in_progress';
    const [first, second] = (await api.getRouteRunDetail(route.id)).stops;

    await api.markRouteRunStopArrived(first.id);
    await api.markRouteRunStopServiced(first.id);
    await api.markRouteRunStopArrived(second.id);
    await expect(api.markRouteRunStopServiced(second.id)).rejects.toThrow('Signature proof is required');
    expect(route.status).toBe('in_progress');
    await api.addRouteRunStopProof(second.id, {
      type: 'SIGNATURE', uri: 'inline-signature',
      metadata: { signerName: 'Jordan Receiver', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }]] },
    });
    await api.markRouteRunStopServiced(second.id);

    expect(route.status).toBe('completed');
    const detail = await api.getRouteRunDetail(route.id);
    expect(detail.stops.every((stop) => stop.actualDeparture)).toBe(true);
    expect(detail.stopEvents.filter((event) => event.eventType === 'SERVICED')).toHaveLength(2);
    // The explicit control must apply the same guard, not merely trust the previous preview status.
    route.status = 'in_progress';
    route.workflowStatus = 'in_progress';
    route.completedAt = undefined;
    await expect(api.completeRouteRun(route.id)).resolves.toMatchObject({ routeRun: { status: 'completed' } });
  });

  it('records rescheduled as a terminal outcome without inventing delivery proof', async () => {
    const { previewState } = await import('../../../services/api.preview');
    const api = await import('./routeRunsApi');
    const route = previewState.routes.find((item) => item.id === 'route-beta-002');
    if (!route) throw new Error('Expected preview route');
    route.status = 'in_progress';
    route.workflowStatus = 'in_progress';
    const [stop] = (await api.getRouteRunDetail(route.id)).stops;
    await api.rescheduleRouteRunStop(stop.id, 'Recipient requested another day');

    const detail = await api.getRouteRunDetail(route.id);
    expect(detail.stops[0]).toMatchObject({ status: 'RESCHEDULED', actualDeparture: expect.any(String) });
    expect(detail.stopEvents.map((event) => event.eventType)).toContain('RESCHEDULED');
    expect(route.status).toBe('completed');
  });

  it('keeps completed routes and their stops immutable after a terminal outcome', async () => {
    const { previewState } = await import('../../../services/api.preview');
    const api = await import('./routeRunsApi');
    const route = previewState.routes.find((item) => item.id === 'route-beta-002');
    if (!route) throw new Error('Expected preview route');
    route.status = 'in_progress';
    route.workflowStatus = 'in_progress';
    const [stop] = (await api.getRouteRunDetail(route.id)).stops;
    await api.rescheduleRouteRunStop(stop.id, 'Recipient requested another day');

    const completedAt = route.completedAt;
    expect(completedAt).toEqual(expect.any(String));
    const attempts = [
      () => api.markRouteRunStopArrived(stop.id),
      () => api.markRouteRunStopServiced(stop.id),
      () => api.failRouteRunStop(stop.id, 'No access'),
      () => api.rescheduleRouteRunStop(stop.id, 'Another date'),
      () => api.addRouteRunStopProof(stop.id, { type: 'DOCUMENT', uri: 'preview-document' }),
      () => api.addRouteRunStopProofFile(stop.id, {
        type: 'DOCUMENT',
        file: { name: 'proof.pdf', type: 'application/pdf', size: 12 } as File,
      }),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toThrow('completed route');
      expect(route.status).toBe('completed');
      expect(route.workflowStatus).toBe('completed');
      expect(route.completedAt).toBe(completedAt);
      const detail = await api.getRouteRunDetail(route.id);
      expect(detail.stops[0]).toMatchObject({
        status: 'RESCHEDULED',
        notes: 'Recipient requested another day',
      });
      expect(detail.stops[0].actualDeparture).toEqual(expect.any(String));
      expect(detail.stops[0].proofStatus?.proofCount).toBe(0);
      expect(detail.stopEvents.map((event) => event.eventType)).toEqual(['RESCHEDULED']);
    }

    await expect(api.startRouteRun(route.id)).rejects.toThrow('completed route');
    await expect(api.dispatchRouteRun(route.id)).rejects.toThrow('completed route');
    expect(route.status).toBe('completed');
    expect(route.completedAt).toBe(completedAt);
  });
});
