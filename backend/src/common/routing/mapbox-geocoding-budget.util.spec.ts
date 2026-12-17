import { describe, expect, it, vi } from 'vitest';
import { reserveMapboxGeocode, type GeocodeBudgetStore } from './mapbox-geocoding-budget.util';

describe('paid geocoding request admission', () => {
  it('shares a stable key for the UTC month and switches keys exactly at the boundary', async () => {
    const store = { status: 'ready', eval: vi.fn<GeocodeBudgetStore['eval']>(async () => 1) };
    const prefix = 'stage:jobs:geocoding';
    const dates = ['2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z', '2026-12-01T00:00:00Z'];
    for (const date of dates) {
      expect(await reserveMapboxGeocode(store, prefix, 100, new Date(date))).toBe(true);
    }
    expect(store.eval.mock.calls.map(([, , key]) => key)).toEqual([
      `${prefix}:1793491200`, `${prefix}:1793491200`, `${prefix}:1796083200`,
    ]);
  });

  it('never treats a late successful reservation as approval after its timeout', async () => {
    vi.useFakeTimers();
    try {
      let approve: (value: number) => void = () => {};
      const reservation = reserveMapboxGeocode({
        status: 'ready', eval: () => new Promise((resolve) => { approve = resolve; }),
      }, 'stage:geocoding', 100, new Date('2026-11-21T00:00:00Z'), 50);
      await vi.advanceTimersByTimeAsync(50);
      approve(1);
      await expect(reservation).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
