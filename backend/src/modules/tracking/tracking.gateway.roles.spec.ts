import { describe, expect, it, vi } from 'vitest';

vi.mock('../../common/websocket/socket-auth.util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/websocket/socket-auth.util')>();
  return { ...actual, authenticateSocket: vi.fn() };
});

import { authenticateSocket } from '../../common/websocket/socket-auth.util';
import { TrackingGateway } from './tracking.gateway';
import { TelemetryAdmissionUnavailableError, TelemetryRateLimitError } from './telemetry-admission.service';

describe('TrackingGateway fleet-read roles', () => {
  function fixture(roles: string[]) {
    const auth = { organizationId: 'org-1', roles, userId: 'user-1', sessionId: 'session-1', token: 'synthetic', expiresAt: Date.now() + 60_000 };
    vi.mocked(authenticateSocket).mockResolvedValue(auth);
    const service = {
      getLatestVehicleLocations: vi.fn(async () => [{ vehicleId: 'vehicle-1' }]),
      getVehicleLocationHistory: vi.fn(async () => [{ vehicleId: 'vehicle-1' }]),
      getStatistics: vi.fn(async () => ({ count: 1 })),
      ingestTelemetry: vi.fn(),
    };
    const gateway = new TrackingGateway(service as never, {} as never, {} as never);
    const authority = {
      authenticateAndAttach: vi.fn(async (_client: unknown, authenticate: () => Promise<unknown>) => {
        await authenticate();
        return true;
      }),
      authorize: vi.fn(async () => auth), emit: vi.fn(), remove: vi.fn(),
    };
    (gateway as unknown as { authority: typeof authority }).authority = authority;
    const client = { id: 'socket-1', join: vi.fn(), emit: vi.fn(), disconnect: vi.fn() };
    return { gateway, service, client, authority };
  }

  it('keeps a driver connected for telemetry but denies fleet snapshots, history and statistics', async () => {
    const { gateway, service, client } = fixture(['DRIVER']);
    await gateway.handleConnection(client as never);
    expect(client.join).not.toHaveBeenCalled();
    expect(service.getLatestVehicleLocations).not.toHaveBeenCalled();
    expect((await gateway.handleSubscribeLocations(client as never)).event).toBe('error');
    expect((await gateway.handleGetVehicleHistory(client as never, { vehicleId: 'other-vehicle' })).event).toBe('error');
    expect((await gateway.handleGetStatistics(client as never)).event).toBe('error');
    expect(service.getVehicleLocationHistory).not.toHaveBeenCalled();
    expect(service.getStatistics).not.toHaveBeenCalled();
  });

  it('allows a dispatcher to receive an organization-scoped initial snapshot', async () => {
    const { gateway, service, client } = fixture(['DISPATCHER']);
    await gateway.handleConnection(client as never);
    expect(client.join).toHaveBeenCalledWith('tracking:org:org-1');
    expect(service.getLatestVehicleLocations).toHaveBeenCalledWith({ organizationId: 'org-1' });
    expect(client.emit).toHaveBeenCalledWith('vehicle:locations', expect.objectContaining({ organizationId: 'org-1', count: 1 }));
  });

  it('does not return backend exception text to an authorized history requester', async () => {
    const { gateway, service, client } = fixture(['DISPATCHER']);
    const errorLog = vi.spyOn((gateway as any).logger, 'error').mockImplementation(() => undefined);
    service.getVehicleLocationHistory.mockRejectedValueOnce(new Error('private database detail'));
    const result = await gateway.handleGetVehicleHistory(client as never, { vehicleId: 'vehicle-1' });
    expect(result).toMatchObject({ event: 'error', data: { message: 'Failed to fetch vehicle history' } });
    expect(JSON.stringify(result)).not.toContain('private database detail');
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('private database detail');
    errorLog.mockRestore();
  });

  it('uses the authenticated fleet, forwards the run and broadcasts only the first persisted accuracy', async () => {
    const { gateway, service, client, authority } = fixture(['DRIVER']);
    const point = { vehicleId: 'vehicle-1', lat: 39, lng: -105, timestamp: '2026-09-29T11:00:00.000Z',
      routeRunId: 'run-1', accuracyMeters: 12.25, organizationId: 'other' };
    service.ingestTelemetry.mockResolvedValueOnce({ ...point, persisted: true })
      .mockResolvedValueOnce({ ...point, persisted: false, currentPositionUpdated: false });
    await gateway.handleDriverLocation(client as never, point);
    expect(service.ingestTelemetry).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-1', metadata: { routeRunId: 'run-1', accuracyMeters: 12.25 },
    }), expect.objectContaining({ organizationId: 'org-1' }));
    const duplicate = await gateway.handleDriverLocation(client as never, point);
    expect(duplicate.data).toMatchObject({ duplicate: true, currentPositionUpdated: false });
    expect(authority.emit).toHaveBeenCalledTimes(1);
    expect(authority.emit).toHaveBeenCalledWith('tracking:org:org-1', 'vehicle:location-update',
      expect.objectContaining({ organizationId: 'org-1', accuracyMeters: 12.25 }), expect.anything());
  });

  it('stores late driver history without broadcasting it as the current location', async () => {
    const { gateway, service, client, authority } = fixture(['DRIVER']);
    service.ingestTelemetry.mockResolvedValueOnce({
      vehicleId: 'vehicle-1', timestamp: '2026-09-29T11:00:00.000Z',
      persisted: true, currentPositionUpdated: false,
    });

    const response = await gateway.handleDriverLocation(client as never, {
      vehicleId: 'vehicle-1', lat: 39, lng: -105, timestamp: '2026-09-29T11:00:00.000Z',
    });

    expect(response).toMatchObject({
      event: 'location:acknowledged',
      data: { currentPositionUpdated: false },
    });
    expect(authority.emit).not.toHaveBeenCalled();
  });

  it('rejects a socket burst before repeated authorization or telemetry writes', async () => {
    const { gateway, service, client, authority } = fixture(['DRIVER']);
    service.ingestTelemetry.mockResolvedValue({
      vehicleId: 'vehicle-1', timestamp: '2026-09-29T11:00:00.000Z',
      persisted: true, currentPositionUpdated: true,
    });
    const results = [];
    for (let index = 0; index < 20; index += 1) {
      results.push(await gateway.handleDriverLocation(client as never, {
        vehicleId: 'vehicle-1', lat: 39, lng: -105,
        timestamp: new Date(Date.parse('2026-09-29T11:00:00.000Z') + index * 1000).toISOString(),
      }));
    }
    expect(service.ingestTelemetry).toHaveBeenCalledTimes(4);
    expect(authority.authorize).toHaveBeenCalledTimes(4);
    expect(results.filter((result) => result.event === 'error')).toHaveLength(16);
    expect(results.at(-1)).toMatchObject({
      event: 'error', data: { code: 'RATE_LIMITED' },
    });
  });

  it('returns a retryable bounded error when the shared driver limit is reached', async () => {
    const { gateway, service, client } = fixture(['DRIVER']);
    service.ingestTelemetry.mockRejectedValueOnce(new TelemetryRateLimitError(4000));
    const response = await gateway.handleDriverLocation(client as never, {
      vehicleId: 'vehicle-1', lat: 39, lng: -105, timestamp: '2026-09-29T11:00:00.000Z',
    });
    expect(response).toMatchObject({
      event: 'error', data: { code: 'RATE_LIMITED', retryAfterMs: 4000 },
    });
  });

  it('returns a bounded unavailable state when shared admission is down', async () => {
    const { gateway, service, client } = fixture(['DRIVER']);
    service.ingestTelemetry.mockRejectedValueOnce(new TelemetryAdmissionUnavailableError());
    const response = await gateway.handleDriverLocation(client as never, {
      vehicleId: 'vehicle-1', lat: 39, lng: -105, timestamp: '2026-09-29T11:00:00.000Z',
    });
    expect(response).toMatchObject({
      event: 'error', data: { code: 'ADMISSION_UNAVAILABLE' },
    });
  });
});
