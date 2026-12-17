import type { DispatchRoute } from '../../../types/dispatch';

export type LatLngTuple = [number, number];

export function routeLine(route: DispatchRoute | null | undefined): {points: LatLngTuple[]; kind: 'road' | 'sequence'} {
  const routeData = route?.routeData as
    | { route?: Array<Record<string, unknown>>; polyline?: { coordinates?: unknown } }
    | undefined;
  const rawStops = routeData?.route ?? route?.optimizedStops ?? [];

  if (routeData?.polyline && Array.isArray(routeData.polyline.coordinates)) {
    const coordinates = routeData.polyline.coordinates
      .map((point) => {
        if (!Array.isArray(point) || point.length < 2) return null;
        const [lng, lat] = point;
        if (!validCoord(lat, lng)) return null;
        return [lat, lng] as LatLngTuple;
      })
      .filter(Boolean) as LatLngTuple[];

    if (coordinates.length >= 2) {
      return { points: coordinates, kind: 'road' };
    }
  }

  if (!Array.isArray(rawStops)) return { points: [], kind: 'sequence' };

  const points = rawStops
    .map((stop: any) => {
      const lat = stop?.location?.latitude ?? stop?.latitude ?? stop?.lat;
      const lng = stop?.location?.longitude ?? stop?.longitude ?? stop?.lng;
      if (!validCoord(lat, lng)) return null;
      return [lat, lng] as LatLngTuple;
    })
    .filter(Boolean) as LatLngTuple[];
  return { points, kind: 'sequence' };
}

const validCoord = (lat: unknown, lng: unknown) =>
  typeof lat === 'number' && Number.isFinite(lat) && Math.abs(lat) <= 90 &&
  typeof lng === 'number' && Number.isFinite(lng) && Math.abs(lng) <= 180;
