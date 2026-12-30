import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDriverManifest } from './driverApi';

const driver = { id: 'driver-one', firstName: 'Synthetic' };
const run = { id: 'route-one', status: 'in_progress' };
const stop = (id: string, status: string) => ({ id, status, presentation: { customerName: id } });
const done = stop('one', 'RESCHEDULED'), pending = stop('two', 'DISPATCHED');
const assignment = { routeRun: run, stops: [done, pending] };
function read(data: unknown) {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-token' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data })));
  return getDriverManifest();
}
afterEach(() => vi.unstubAllGlobals());

describe('real driver manifest', () => {
  it('preserves reported starts separately from scheduled starts without inventing them', async () => {
    const actualStart = '2026-12-21T05:35:00Z';
    const { routes } = await read({ driver, items: [{ ...assignment, routeRun: { ...run, actualStart } }] });
    expect(routes[0].routeRun).toMatchObject({ actualStart, plannedStart: null });
    expect((await read({ driver, items: [assignment] })).routes[0].routeRun.actualStart).toBeNull();
  });

  it('shows exactly the real assigned route and next stop from the canonical list or the older named list', async () => {
    for (const rows of [{ items: [{ ...assignment, nextStop: pending }], total: 1 }, { routes: [assignment] }]) {
      const manifest = await read({ driver, ...rows });
      expect(manifest.driver.id).toBe(driver.id);
      expect(manifest.routes.map(r => r.routeRun.id)).toEqual([run.id]);
      expect(manifest.routes[0].nextStop?.presentation?.customerName).toBe('two');
      expect(manifest.routes[0].progress).toEqual({ totalStops: 2, remainingStops: 1, completedStops: 1, nextStopId: 'two' });
    }
    const legacy = await read({ driver, routes: [{ ...assignment, routeRun: { ...run, status: 'dispatched' } }] });
    expect(legacy.routes[0]).toMatchObject({ routeRun: { status: 'dispatched' }, nextStop: { id: 'two' } });
  });

  it('accepts an actually empty assignment set, but not a missing, mixed or partial response', async () => {
    expect((await read({ driver, items: [], total: 0 })).routes).toEqual([]);
    for (const body of [null, {}, { driver }, { driver: { id: ' ' }, routes: [] },
      { driver, items: [], total: 1 }, { driver, items: [], routes: [assignment] },
      { driver, items: {}, routes: [assignment] }]) {
      await expect(read(body)).rejects.toThrow(/verifiable assignment list/);
    }
  });

  it('refuses the entire malformed list instead of manufacturing a route or pending stop', async () => {
    for (const bad of [null, { routeRun: run }, { ...assignment, routeRun: {} },
      { ...assignment, routeRun: { ...run, status: 'unknown' } }, { ...assignment, stops: [null] },
      { ...assignment, stops: [stop('', 'PENDING')] }, { ...assignment, stops: [stop('incomplete', '')] },
      { ...assignment, stops: [stop('unknown', 'not-yet-supported')] }, { ...assignment, stops: [pending, pending] },
      { ...assignment, nextStop: stop('outside-this-route', 'DISPATCHED') },
      { ...assignment, nextStop: { ...pending, status: 'ARRIVED' } }]) {
      await expect(read({ driver, items: [assignment, bad] })).rejects.toThrow(/verifiable assignment list/);
    }
    await expect(read({ driver, routes: [assignment, assignment] })).rejects.toThrow(/verifiable assignment list/);
  });

  it('never revives an explicitly absent next stop, a terminal stop, or a completed/cancelled route', async () => {
    for (const row of [{ ...assignment, nextStop: null }, { ...assignment, nextStop: done },
      { routeRun: run, stops: ['SERVICED','FAILED','SKIPPED','RESCHEDULED'].map(s => stop(s, s)) },
      ...['completed','failed','cancelled'].map(status => ({ ...assignment, nextStop: pending, routeRun: { ...run, status } }))]) {
      const { routes: [route] } = await read({ driver, routes: [row] });
      expect(route.nextStop).toBeNull();
      expect(route.progress.nextStopId).toBeNull();
    }
  });

  it('does not fabricate zero coordinates, a fresh telemetry timestamp or captured proof from malformed optional fields', async () => {
    const item = { ...pending, presentation: { location: { latitude: 0 } },
      proofStatus: { signatureCaptured: 'false', proofCaptured: 'false' } };
    const { routes: [route] } = await read({ driver, items: [{ routeRun: run, stops: [item],
      latestTelemetry: { latitude: 0, longitude: 0 } }] });
    expect(route.latestTelemetry).toBeNull();
    expect(route.stops[0].presentation?.location).toBeNull();
    expect(route.stops[0].proofStatus).toMatchObject({ signatureCaptured: false, proofCaptured: false });
    const position = { latitude: 0, longitude: 0, timestamp: '2026-01-01T15:00:00.000Z' };
    expect((await read({ driver, routes: [{ ...assignment, latestTelemetry: position }] })).routes[0].latestTelemetry)
      .toMatchObject(position);
  });
});
