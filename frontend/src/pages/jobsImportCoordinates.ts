type Point = { lat: number; lng: number };
type Stop = 'pickup' | 'delivery';

const present = (value: unknown) =>
  value != null && (typeof value !== 'string' || value.trim().length > 0);

const decimal = (value: unknown) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())) return Number(value);
  return NaN;
};

export function readImportCoordinate(record: Record<string, unknown>, stop: Stop, row: number): Point | undefined {
  const nested = record[`${stop}Location`];
  let latValue = record[`${stop}Lat`];
  let lngValue = record[`${stop}Lng`];
  const hasColumns = present(latValue) || present(lngValue);
  if (!hasColumns && nested == null) return undefined;
  const invalid = () => new Error(
    `Import blocked: Job ${row} has invalid ${stop} coordinates. Supply one complete latitude/longitude pair or leave both blank.`,
  );
  if (nested != null) {
    if (hasColumns || typeof nested !== 'object' || Array.isArray(nested)) throw invalid();
    const location = nested as Record<string, unknown>;
    const short = present(location.lat) || present(location.lng);
    const long = present(location.latitude) || present(location.longitude);
    const geoJson = present(location.type) || present(location.coordinates);
    if ([short, long, geoJson].filter(Boolean).length !== 1) throw invalid();
    if (geoJson) {
      if (location.type !== 'Point' || !Array.isArray(location.coordinates) || location.coordinates.length !== 2) throw invalid();
      [lngValue, latValue] = location.coordinates;
    } else {
      latValue = short ? location.lat : location.latitude;
      lngValue = short ? location.lng : location.longitude;
    }
  }
  const lat = decimal(latValue);
  const lng = decimal(lngValue);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw invalid();
  return { lat, lng };
}
