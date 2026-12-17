import { getTelemetryFreshness } from '../../features/tracking/telemetryHistory';

// Derive identities from the route, not its index in a search or the order of
// a response. No route IDs or location data need to be stored in the browser.
function hashId(id: string) {
  let h = 2166136261;
  for (let i = 0; i < id.length; ++i) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return (h ^ (h >>> 16)) >>> 0;
}

function colorAt(seed: number, hue: number) {
  const saturation = 0.56 + (seed % 30) / 100;
  let light = 0.31 + ((seed >>> 8) % 10) / 100;
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    return Math.round(255 * (light - saturation * light * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  // Every route uses white pin text and a white outline; in particular,
  // yellows/greens need lower lightness than neighboring blues to pass 4.5:1.
  let rgb: number[];
  for (;;) {
    rgb = [channel(0), channel(8), channel(4)];
    const [r, g, b] = rgb.map(v => v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    if (.2126 * r + .7152 * g + .0722 * b <= .18) break;
    light -= .01;
  }
  return '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
}

export function routeIdentityColors(ids: readonly string[]): Map<string, string> {
  const used = new Set<string>();
  const colors = new Map<string, string>();
  for (const id of [...new Set(ids)].sort()) {
    const seed = hashId(id);
    // Spread sequential route numbers around the wheel instead of giving
    // neighboring numbers nearly identical hues. Arbitrary IDs remain stable.
    const suffix = /^(.*?)(\d{1,8})$/.exec(id);
    const hue = suffix
      ? ((hashId(suffix[1]) % 360) + Number(suffix[2]) * 137.508) % 360
      : (seed % 36000) / 100;
    let color = colorAt(seed, hue);
    // Resolve exact RGB collisions against the whole supplied fleet before UI
    // filtering. A different hue is not by itself an accessible identifier.
    for (let offset = 1; used.has(color); offset++) {
      const next = hashId(id + ':' + offset);
      color = colorAt(next, (next % 36000) / 100);
    }
    used.add(color);
    colors.set(id, color);
  }
  return colors;
}

// Publish creates a new dispatch route ID but retains its planning group.
// Keep that group's identity unless more than one visible run refers to it.
export function operationalRouteColors(routes: readonly { id: string; routeData?: unknown }[]) {
  const groups = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const route of routes) {
    const group = (route.routeData as { routePlanGroupId?: unknown } | null)?.routePlanGroupId;
    if (typeof group === 'string' && group) {
      groups.set(route.id, group);
      counts.set(group, (counts.get(group) || 0) + 1);
    }
  }
  const routeIds = new Set(routes.map(r => r.id));
  const keys = routes.map(({ id }) => {
    const group = groups.get(id);
    return group && counts.get(group) === 1 && !routeIds.has(group) ? group : id;
  });
  const palette = routeIdentityColors(keys);
  return new Map(routes.map(({ id }, i) => [id, palette.get(keys[i])!]));
}

export interface VehicleFix { lat: number; lng: number; timestamp?: string; accuracyMeters?: number }
export interface FleetMapVehicle {
  id: string; make: string; model: string; licensePlate: string; currentLocation?: VehicleFix;
  routeAssignments?: Array<{ id: string; status: string }>;
}

export function vehicleFix(raw?: Record<string, unknown> | null): VehicleFix | undefined {
  if (!raw) return undefined;
  const { lat, lng, timestamp, accuracyMeters } = raw;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90 ||
      typeof lng !== 'number' || !Number.isFinite(lng) || Math.abs(lng) > 180) return undefined;
  return { lat, lng,
    ...(typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)) ? { timestamp } : {}),
    ...(typeof accuracyMeters === 'number' && Number.isFinite(accuracyMeters) && accuracyMeters >= 0 ? { accuracyMeters } : {}),
  };
}

export function describeFix(fix: VehicleFix, nowMs = Date.now()) {
  // Never present a future reading as live. Preserve the reported time.
  const freshness = fix.timestamp && Date.parse(fix.timestamp) > nowMs
    ? 'unavailable' : getTelemetryFreshness(fix.timestamp, nowMs);
  const label = freshness === 'live' ? 'Recently reported position'
    : freshness === 'delayed' ? 'Delayed position report'
    : freshness === 'stale' ? 'Last known position · stale report'
    : 'Last reported position · freshness unknown';
  return { freshness, label };
}

export function truckBadgeSize(zoom: number): { size: [number, number]; anchor: [number, number] } {
  const size: [number, number] = zoom >= 16 ? [48, 44] : [32, 33];
  return { size, anchor: [size[0] / 2, size[1]] };
}
