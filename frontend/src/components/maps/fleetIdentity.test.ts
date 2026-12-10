import { describe, expect, it } from 'vitest';
import { routeIdentityColors, vehicleFix, describeFix, truckBadgeSize } from './fleetIdentity';

describe('fleet map identity', () => {
  it('does not recycle a small palette, and is independent of route order', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `route-${i}`);
    const colors = routeIdentityColors(ids);
    expect(new Set(colors.values()).size).toBe(ids.length);
    expect([...colors.values()].every(color => /^#[a-f0-9]{6}$/.test(color))).toBe(true);
    const contrasts = [...colors.values()].map(color => {
      const [r, g, b] = color.slice(1).match(/../g)!.map(hex => parseInt(hex, 16) / 255)
        .map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
      return 1.05 / (.05 + .2126 * r + .7152 * g + .0722 * b);
    });
    expect(Math.min(...contrasts)).toBeGreaterThanOrEqual(4.5);
    expect(routeIdentityColors([...ids].reverse())).toEqual(colors);
    expect(routeIdentityColors([ids[902]]).get(ids[902])).toBe(colors.get(ids[902]));
  });
  it('only accepts an actual in-range fix, with no invented precision', () => {
    expect(vehicleFix({ lat: null, lng: 2 })).toBeUndefined();
    expect(vehicleFix({ lat: 91, lng: 2 })).toBeUndefined();
    expect(vehicleFix({ lat: 0, lng: 0, accuracyMeters: -10, timestamp: 'invalid' })).toEqual({ lat: 0, lng: 0 });
    expect(describeFix({ lat: 3, lng: 2 }).freshness).toBe('unavailable');
    const now = Date.parse('2026-01-03T12:00:00Z');
    const fix = vehicleFix({ lat: 3, lng: 2, accuracyMeters: 18, timestamp: '2026-01-03T11:49:00Z' })!;
    expect(fix.accuracyMeters).toBe(18);
    expect(describeFix(fix, now).freshness).toBe('stale');
  });
  it('keeps the pin tip anchored to the report coordinate at both zoom levels', () => {
    for (const zoom of [8, 17]) {
      const { size, anchor } = truckBadgeSize(zoom);
      expect(anchor).toEqual([size[0] / 2, size[1]]);
    }
    expect(truckBadgeSize(17).size[0]).toBeGreaterThan(truckBadgeSize(8).size[0]);
  });
});
