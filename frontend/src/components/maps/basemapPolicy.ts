import type { StyleSpecification, LayerSpecification } from 'maplibre-gl';
import type { TrovanMapStyle } from './mapPresentation';
import daylightLayers from './daylightLayers.json';

const styles = { clean: 'streets', streets: 'streets-night', satellite: 'imagery' } as const;
const previewService = 'https://basemaps.arcgis.com/arcgis/rest/services/World_Basemap_v2/VectorTileServer';
export const credit = 'Powered by Esri · Esri, TomTom, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors, GIS User Community';
export type BasemapAccess = { kind: 'preview' } | { kind: 'hosted'; key: string } | { kind: 'unconfigured' };
export function basemapAccess(host: string, localBuild: boolean, browserKey?: string): BasemapAccess {
  if (localBuild && ['127.0.0.1', 'localhost', '[::1]'].includes(host)) return { kind: 'preview' };
  return browserKey?.trim() ? { kind: 'hosted', key: browserKey.trim() } : { kind: 'unconfigured' };
}
export function hostedStyleUrl(mode: TrovanMapStyle, key: string) {
  const url = new URL('https://basemapstyles-api.arcgis.com/arcgis/rest/services/styles/v2/styles/arcgis/' + styles[mode]);
  url.searchParams.set('token', key);
  return url.toString();
}
const night: Record<string, string> = {
  '#f4f2ed':'#202d38','#cce5c4':'#29443f','#e5e4e9':'#384254','#a8d7ec':'#284c66','#9fcfe7':'#325d74',
  '#e4e0da':'#333e49','#d9d5ce':'#46505a','#e0ddd7':'#323f49','#ffffff':'#53616b','#dedbd5':'#35434e',
  '#d9d6cf':'#3e4c58','#d3cdc1':'#465461','#fffefa':'#6a7880','#dcbd82':'#705f49','#ffe4a9':'#9e8969',
  '#fffffa':'#212b36','#50565c':'#d2dbe0','#494f55':'#d5dee5','#434a50':'#e2e9ec',
  '#64553c':'#fff0cd','#436a4d':'#b0ceba','#53616b':'#cad5df','#394554':'#f3f6f9',
};
export function approvedLayers(source: string, dusk = false): LayerSpecification[] {
  return daylightLayers.map(layer => ({
    ...layer, ...('source' in layer ? { source } : {}),
    paint: Object.fromEntries(Object.entries(layer.paint).map(([k,v]) =>
      [k, dusk && typeof v === 'string' ? night[v] ?? v : v])),
  })) as LayerSpecification[];
}
export function previewStyle(appearance: TrovanMapStyle): StyleSpecification {
  if (appearance === 'satellite') return {
    version: 8, sources: { aerial: { type: 'raster', tileSize: 256, maxzoom: 19, attribution: 'Tiles © Esri, Maxar, Earthstar Geographics and the GIS User Community',
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'] } },
    layers: [{ id: 'aerial', type: 'raster', source: 'aerial' }],
  };
  return { version: 8, glyphs: previewService + '/resources/fonts/{fontstack}/{range}.pbf',
    sources: { esri: { type: 'vector', tiles: [previewService + '/tile/{z}/{y}/{x}.pbf'], maxzoom: 16, attribution: credit } },
    layers: approvedLayers('esri', appearance === 'streets') };
}
export function applyHostedDaylight(style: StyleSpecification): StyleSpecification {
  // Only apply the reviewed rules to a compatible Esri street source. Retain its
  // authenticated tile/glyph endpoints and attribution, not prototype endpoints.
  const road = style.layers.find(l => 'source-layer' in l && l['source-layer'] === 'Road');
  if (!road || !('source' in road) || typeof road.source !== 'string' || !style.glyphs ||
      !style.layers.some(l => 'source-layer' in l && l['source-layer'] === 'Road/label' && l.source === road.source)) return style;
  return { ...style, layers: approvedLayers(road.source) };
}
