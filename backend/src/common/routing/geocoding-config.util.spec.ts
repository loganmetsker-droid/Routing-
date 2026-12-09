import { describe, expect, it } from 'vitest';
import {
  buildGeocodingRequest,
  coordinateFromGeocodingResponse,
  getMissingGeocodingConfig,
} from './geocoding-config.util';

describe('geocoding provider configuration', () => {
  const approved = {
    NODE_ENV: 'staging',
    GEOCODING_PROVIDER: 'mapbox',
    GEOCODING_API_KEY: 'fixture-key',
    GEOCODING_PERMANENT_ENABLED: 'true',
    GEOCODING_MONTHLY_REQUEST_LIMIT: '100',
  };

  it('requires contracted geocoding in hosted environments', () => {
    expect(getMissingGeocodingConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv))
      .toEqual([
        'GEOCODING_PROVIDER=mapbox',
        'GEOCODING_API_KEY',
        'GEOCODING_PERMANENT_ENABLED=true',
        'GEOCODING_MONTHLY_REQUEST_LIMIT (positive integer)',
      ]);
  });

  it('uses the documented permanent-only v6 endpoint and preserves the complete address', () => {
    const address = '100 Main St #2, Denver, CO';
    const request = buildGeocodingRequest(address, approved);
    expect(request?.provider).toBe('mapbox');
    expect(request?.url.origin).toBe('https://api.mapbox.com');
    expect(request?.url.pathname).toBe('/search/geocode/v6/forward');
    expect(request?.url.searchParams.get('q')).toBe(address);
    expect(request?.url.searchParams.get('permanent')).toBe('true');
    expect(request?.url.searchParams.get('autocomplete')).toBe('false');
    expect(request?.url.searchParams.get('limit')).toBe('1');
    expect(request?.url.searchParams.get('access_token')).toBe('fixture-key');
    expect(getMissingGeocodingConfig(approved)).toEqual([]);
  });

  it.each([
    { GEOCODING_PERMANENT_ENABLED: 'false' },
    { GEOCODING_MONTHLY_REQUEST_LIMIT: '0' },
    { GEOCODING_MONTHLY_REQUEST_LIMIT: '1e2' },
    { GEOCODING_BASE_URL: 'https://api.mapbox.com/geocoding/v5/mapbox.places' },
    { GEOCODING_BASE_URL: 'https://other.example.test/search/geocode/v6/forward' },
    { GEOCODING_BASE_URL: 'https://api.mapbox.com/search/geocode/v6/forward?permanent=false' },
    { GEOCODING_API_KEY: '' },
  ])('won’t build requests when billable or permanent settings are invalid: %j', (change) => {
    const env = { ...approved, ...change };
    expect(getMissingGeocodingConfig(env)).not.toEqual([]);
    expect(buildGeocodingRequest('100 Main St', env)).toBeNull();
  });

  it('parses typed v6 points without accepting legacy or malformed coordinates', () => {
    expect(coordinateFromGeocodingResponse('mapbox', {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-104.9903, 39.7392] } }],
    })).toEqual({ lat: 39.7392, lng: -104.9903 });
    for (const feature of [
      { center: [-104.9, 39.7] },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [null, 39.7] } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [-185, 39.7] } },
    ]) {
      expect(coordinateFromGeocodingResponse('mapbox', { type: 'FeatureCollection', features: [feature] }))
        .toEqual({});
    }
  });

  it('does not permit Nominatim in hosted environments', () => {
    expect(buildGeocodingRequest('100 Main St', {
      NODE_ENV: 'staging',
      GEOCODING_PROVIDER: 'nominatim',
    } as NodeJS.ProcessEnv)).toBeNull();
  });
});
