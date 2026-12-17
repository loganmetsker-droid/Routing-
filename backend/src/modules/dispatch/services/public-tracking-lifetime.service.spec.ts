import { PublicTrackingLifetimeService, statusSummary } from './public-tracking-lifetime.service';

describe('public tracking fail-closed summary contract', () => {
  it('excludes vehicle, positions, ETA, planned journey and stop details from the persisted summary', () => {
    const result = statusSummary({
      ok: true, organization: { id: 'public', name: 'Trovan', slug: 'trovan', branding: {} },
      routeRun: { id: 'private-id', status: 'completed', vehicleId: 'vehicle-secret', eta: 'future-journey' },
      stops: [{ id: 'stop-secret', stopSequence: 1, status: 'ARRIVED' }],
      vehicle: { id: 'vehicle-secret', make: 'Private', model: 'Private', licensePlate: 'PRIVATE' },
      latestTelemetry: { latitude: 39.75, longitude: -104.99, timestamp: new Date().toISOString() },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(result.routeRun).toMatchObject({ id: 'public-route', status: 'completed', vehicleId: null });
    expect(result.latestTelemetry).toBeNull(); expect(result.vehicle).toBeNull(); expect(result.stops).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/39\.75|future-journey|secret|PRIVATE|private-id/);
  });
  it('rejects an unbound legacy token that cannot be revoked across reactivation', async () => {
    const transaction = vi.fn(); const present = vi.fn();
    const service = new PublicTrackingLifetimeService({ manager: { transaction } } as any);
    await expect(service.read({ routeId: 'old-route', exp: Math.floor(Date.now() / 1000) + 60 }, present))
      .rejects.toThrow('expired or unavailable');
    expect(present).not.toHaveBeenCalled(); expect(transaction).not.toHaveBeenCalled();
  });
  it.each([undefined, 0, 1])('rejects absent or expired token expiry (%s) before lookup', async exp => {
    const transaction = vi.fn();
    const service = new PublicTrackingLifetimeService({ manager: { transaction } } as any);
    await expect(service.read({ exp }, vi.fn())).rejects.toThrow('expired');
    expect(transaction).not.toHaveBeenCalled();
  });
});
