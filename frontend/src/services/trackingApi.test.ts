import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getTrackingLocations,
  getVehicleTrackingHistory,
  normalizeTrackingHistoryResponse,
  normalizeTrackingReadiness,
} from './trackingApi';

describe('authenticated map feeds', () => {
  const fix = { vehicleId: 'truck-1', latitude: 39.1, longitude: -94.5, timestamp: '2026-12-23T11:10:00Z' };
  const summary = { activeVehicles: 1, staleVehicles: 0, totalVehiclesInOrganization: 1 };
  function respond(data: unknown) {
    vi.stubGlobal('localStorage', { getItem: () => 'synthetic-token' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data })));
  }
  afterEach(() => vi.unstubAllGlobals());

  it('shows an actual fix from the HTTP items envelope and keeps missing accuracy unknown', async () => {
    respond({ items: [fix], total: 1, generatedAt: fix.timestamp, summary });
    const result = await getTrackingLocations();
    expect(result).toMatchObject({ count: 1, vehicles: [fix], timestamp: fix.timestamp, summary });
    expect(result.vehicles[0].accuracyMeters).toBeUndefined();
  });

  it('keeps named vehicle feeds compatible and does not synthesize a position from a blank', async () => {
    respond({ vehicles: [fix, { ...fix, latitude: ' ' }] });
    expect(await getTrackingLocations()).toMatchObject({ count: 1, vehicles: [fix] });
  });

  it('does not turn unreported speed or heading into a stationary, northbound fix', async () => {
    respond({ items: [{ ...fix, speed: null, heading: ' ' }, { ...fix, vehicleId: 'truck-2', speed: 0, heading: '0' }] });
    const { vehicles } = await getTrackingLocations();
    expect(vehicles[0].speed).toBeUndefined();
    expect(vehicles[0].heading).toBeUndefined();
    expect(vehicles[1]).toMatchObject({ speed: 0, heading: 0 });
  });

  it('distinguishes a verified empty fleet from a partial response', async () => {
    respond({ items: [], total: 0 });
    expect(await getTrackingLocations()).toMatchObject({ count: 0, vehicles: [] });
    respond({ items: [], total: 1 });
    await expect(getTrackingLocations()).rejects.toThrow();
    respond({ summary });
    await expect(getTrackingLocations()).rejects.toThrow();
  });

  it('restores bounded history from items in time order with no invented fixes', async () => {
    const earlier = { ...fix, timestamp: '2026-12-23T10:00:00Z', accuracyMeters: 20 };
    respond({ items: [fix, earlier, { ...fix, longitude: null }], total: 3, vehicleId: fix.vehicleId,
      rangeHours: 6, pointLimit: 3, pointLimitReached: true });
    expect(await getVehicleTrackingHistory(fix.vehicleId, 6)).toMatchObject({
      history: [earlier, fix], count: 2, oldestAt: earlier.timestamp, newestAt: fix.timestamp,
      rangeHours: 6, pointLimit: 3, pointLimitReached: true,
    });
  });

  it('does not substitute a named list when the HTTP history is invalid', async () => {
    respond({ vehicleId: fix.vehicleId, items: null, total: 1, history: [fix] });
    await expect(getVehicleTrackingHistory(fix.vehicleId)).rejects.toThrow(/incomplete/);
    expect(await getVehicleTrackingHistory('')).toMatchObject({ history: [], count: 0 });
  });
});

describe('normalizeTrackingReadiness', () => {
  it('unwraps the backend API envelope and defaults sparse readiness counts', () => {
    const readiness = normalizeTrackingReadiness({
      data: {
        ready: true,
        checkedAt: '2026-06-13T04:30:05.005Z',
        organizationId: 'org-1',
        summary: {
          telemetryRecords: 0,
          vehiclesTracked: 0,
          activeVehicles: 0,
        },
      },
      meta: { request_id: 'req-1', timestamp: '2026-06-13T04:30:05.005Z' },
      error: null,
    });

    expect(readiness).toEqual({
      ready: true,
      checkedAt: '2026-06-13T04:30:05.005Z',
      organizationId: 'org-1',
      summary: {
        telemetryRecords: 0,
        vehiclesTracked: 0,
        activeVehicles: 0,
        latestTelemetryAt: undefined,
      },
    });
  });
});

describe('normalizeTrackingHistoryResponse', () => {
  it('rejects blank/boolean coordinates and never assumes the accuracy of valid reports', () => {
    const sample = { vehicleId: 'test', latitude: 30, longitude: -104, timestamp: '2026-01-05T10:00:00Z' };
    const response = normalizeTrackingHistoryResponse({ history: [
      { ...sample, latitude: '  ' }, { ...sample, latitude: true }, { ...sample, longitude: null },
      { ...sample, accuracyMeters: null }, { ...sample, accuracyMeters: -1 },
      { ...sample, latitude: 0, longitude: 0, accuracyMeters: 12.5 },
    ] }, 'test', 4);
    expect(response.history.map(report => report.accuracyMeters)).toEqual([undefined, undefined, 12.5]);
    expect(response.history.at(-1)).toMatchObject({ latitude: 0, longitude: 0 });
  });
  it('unwraps, sorts, and describes a bounded telemetry history response', () => {
    const history = normalizeTrackingHistoryResponse(
      {
        data: {
          vehicleId: 'vehicle-1',
          organizationId: 'org-1',
          rangeHours: 6,
          pointLimit: 1000,
          pointLimitReached: false,
          source: 'telemetry',
          history: [
            {
              vehicleId: 'vehicle-1',
              location: { lat: 39.8, lng: -104.9 },
              timestamp: '2026-08-04T12:05:00.000Z',
            },
            {
              vehicleId: 'vehicle-1',
              latitude: 39.7,
              longitude: -105,
              timestamp: '2026-08-04T12:00:00.000Z',
            },
          ],
        },
      },
      'vehicle-fallback',
      24,
    );

    expect(history).toMatchObject({
      vehicleId: 'vehicle-1',
      organizationId: 'org-1',
      rangeHours: 6,
      count: 2,
      order: 'ascending',
      source: 'telemetry',
      oldestAt: '2026-08-04T12:00:00.000Z',
      newestAt: '2026-08-04T12:05:00.000Z',
    });
    expect(history.history.map((point) => point.timestamp)).toEqual([
      '2026-08-04T12:00:00.000Z',
      '2026-08-04T12:05:00.000Z',
    ]);
  });

  it('drops malformed coordinates and timestamps rather than presenting fresh telemetry', () => {
    const history = normalizeTrackingHistoryResponse(
      {
        history: [
          {
            vehicleId: 'vehicle-1',
            latitude: 91,
            longitude: -105,
            timestamp: '2026-08-04T12:00:00.000Z',
          },
          {
            vehicleId: 'vehicle-1',
            latitude: 39.7,
            longitude: -105,
          },
        ],
      },
      'vehicle-1',
      6,
    );

    expect(history.history).toEqual([]);
    expect(history.count).toBe(0);
  });
});
