export type GeocodingProvider = 'disabled' | 'mapbox' | 'nominatim';
const MAPBOX_FORWARD_URL = 'https://api.mapbox.com/search/geocode/v6/forward';

export function isHostedGeocodingRuntime(env: NodeJS.ProcessEnv = process.env) {
  return ['production', 'staging'].includes(env.NODE_ENV || '');
}

export function getGeocodingProvider(env: NodeJS.ProcessEnv = process.env): GeocodingProvider {
  const configured = String(env.GEOCODING_PROVIDER || 'disabled').trim().toLowerCase();
  if (configured === 'mapbox') return 'mapbox';
  if (configured === 'nominatim' || configured === 'osm') return 'nominatim';
  return 'disabled';
}

export function getMissingGeocodingConfig(env: NodeJS.ProcessEnv = process.env) {
  if (!isHostedGeocodingRuntime(env)) return [];
  const missing: string[] = [];
  if (getGeocodingProvider(env) !== 'mapbox') {
    missing.push('GEOCODING_PROVIDER=mapbox');
  }
  return [...missing, ...getMissingMapboxConfig(env)];
}

export function getMapboxMonthlyRequestLimit(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.GEOCODING_MONTHLY_REQUEST_LIMIT?.trim();
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const count = Number(raw);
  return Number.isSafeInteger(count) ? count : undefined;
}

function getMissingMapboxConfig(env: NodeJS.ProcessEnv) {
  const missing: string[] = [];
  if (!String(env.GEOCODING_API_KEY || '').trim()) {
    missing.push('GEOCODING_API_KEY');
  }
  if (env.GEOCODING_PERMANENT_ENABLED !== 'true') missing.push('GEOCODING_PERMANENT_ENABLED=true');
  if (!getMapboxMonthlyRequestLimit(env)) missing.push('GEOCODING_MONTHLY_REQUEST_LIMIT (positive integer)');
  const endpoint = env.GEOCODING_BASE_URL?.trim();
  if (endpoint && endpoint !== MAPBOX_FORWARD_URL) {
    missing.push('GEOCODING_BASE_URL (omit or use the Mapbox v6 forward endpoint)');
  }
  return missing;
}

export function buildGeocodingRequest(
  address: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const provider = getGeocodingProvider(env);
  if (provider === 'mapbox') {
    const query = address.trim();
    if (getMissingMapboxConfig(env).length || !query || query.length > 256 ||
        query.includes(';') || query.split(/\s+/).length > 20) return null;
    const url = new URL(MAPBOX_FORWARD_URL);
    url.searchParams.set('q', query);
    url.searchParams.set('access_token', env.GEOCODING_API_KEY!.trim());
    url.searchParams.set('permanent', 'true');
    url.searchParams.set('autocomplete', 'false');
    url.searchParams.set('format', 'geojson');
    url.searchParams.set('limit', '1');
    url.searchParams.set('country', env.GEOCODING_COUNTRY || 'us');
    url.searchParams.set('types', 'address,place,postcode');
    return { provider, url, headers: { Accept: 'application/json' } };
  }

  if (provider === 'nominatim' && !isHostedGeocodingRuntime(env)) {
    const baseUrl = String(
      env.GEOCODING_BASE_URL || 'https://nominatim.openstreetmap.org/search',
    );
    const url = new URL(baseUrl);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    url.searchParams.set('countrycodes', env.GEOCODING_COUNTRY || 'us');
    url.searchParams.set('q', address);
    return {
      provider,
      url,
      headers: {
        Accept: 'application/json',
        'User-Agent':
          env.GEOCODING_USER_AGENT ||
          'TrovanDispatch/1.0 (local route planning geocoder)',
      },
    };
  }

  return null;
}

export function coordinateFromGeocodingResponse(
  provider: Exclude<GeocodingProvider, 'disabled'>,
  payload: unknown,
) {
  if (provider === 'mapbox') {
    if (!payload || typeof payload !== 'object') return {};
    const collection = payload as {
      type?: unknown;
      features?: Array<{ type?: unknown; geometry?: { type?: unknown; coordinates?: unknown } }>;
    };
    if (collection.type !== 'FeatureCollection' || !Array.isArray(collection.features)) return {};
    const feature = collection.features[0];
    const point = feature?.geometry;
    if (feature?.type !== 'Feature' || point?.type !== 'Point' || !Array.isArray(point.coordinates)) return {};
    const [lng, lat] = point.coordinates;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng) ||
        lat < -90 || lat > 90 || lng < -180 || lng > 180) return {};
    return { lat, lng };
  }

  const best = Array.isArray(payload) ? payload[0] : undefined;
  return best && typeof best === 'object'
    ? {
        lat: (best as Record<string, unknown>).lat,
        lng:
          (best as Record<string, unknown>).lon ??
          (best as Record<string, unknown>).lng,
      }
    : {};
}
