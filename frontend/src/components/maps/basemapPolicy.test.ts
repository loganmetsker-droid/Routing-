import { describe, expect, it } from 'vitest';
import { applyHostedDaylight, basemapAccess, hostedStyleUrl, previewStyle } from './basemapPolicy';

describe('basemap access and cartography', () => {
  it('keeps prototype endpoints on loopback; no silent fallback when a real deployment lacks credentials', () => {
    for (const host of ['preview.example.com', 'localhost.example.com', 'app.trytrovan.com']) {
      expect(basemapAccess(host, true)).toEqual({kind: 'unconfigured'});
    }
    expect(basemapAccess('127.0.0.1', false)).toEqual({kind: 'unconfigured'});
    expect(basemapAccess('127.0.0.1', true)).toEqual({kind: 'preview'});
    expect(basemapAccess('app.trytrovan.com', false, 'display-only')).toEqual({kind: 'hosted', key:'display-only'});
    expect(new URL(hostedStyleUrl('satellite','test')).hostname).toBe('basemapstyles-api.arcgis.com');
  });
  it('offers distinct street appearances, brings buildings in at street zoom, and separates aerial imagery', () => {
    const day = previewStyle('clean'), night = previewStyle('streets');
    expect(day.layers.find(l => l.id === 'footprints')?.minzoom).toBeGreaterThan(14);
    expect(day.layers.find(l => l.id === 'side streets')?.minzoom).toBeGreaterThan(day.layers.find(l => l.id === 'cities')!.minzoom!);
    expect(day.layers[0]).not.toEqual(night.layers[0]);
    expect(previewStyle('satellite').layers[0].type).toBe('raster');
  });
  it('preserves provider endpoints and credits and never injects preview data into a hosted map', () => {
    const original = previewStyle('clean');
    original.sources = { esri: { type:'vector', url: 'https://example.invalid/authorized', attribution:'provider' } };
    original.glyphs = 'https://example.invalid/fonts/{fontstack}/{range}.pbf';
    const styled = applyHostedDaylight(original);
    expect(styled.sources).toBe(original.sources);
    expect(styled.glyphs).toBe(original.glyphs);
    expect(JSON.stringify(styled)).not.toContain('World_Basemap_v2');
    const noRoads = previewStyle('satellite');
    expect(applyHostedDaylight(noRoads)).toBe(noRoads);
  });
});
