import { useCallback, useEffect, useState } from 'react';
import { Box, Button, type SxProps, type Theme } from '@mui/material';
import { trovanMapTokens } from '../../theme/designTokens';
import './mapPresentation.css';

export const trovanRoutePalette = trovanMapTokens.routePalette;
// Preserve callers' internal identifiers; UI labels describe the actual views.
export type TrovanMapStyle = 'clean' | 'streets' | 'satellite';
export const trovanMapLayers = {
  clean: { label: 'Daylight', tileFilter: 'none' },
  streets: { label: 'Dusk', tileFilter: 'none' },
  satellite: { label: 'Aerial', tileFilter: 'none' },
} as const;
export const trovanMapLayer = trovanMapLayers.clean;
export const trovanOverviewMapLayer = trovanMapLayer;
export const TROVAN_MAP_STYLE_STORAGE_KEY = 'trovan.map.appearance.v3';
const eventName = 'trovan-map-appearance';
const valid = (value: unknown): value is TrovanMapStyle => value === 'clean' || value === 'streets' || value === 'satellite';

export function usePersistedTrovanMapStyle(initial: TrovanMapStyle = 'clean', independent = false) {
  const [style, setStyle] = useState<TrovanMapStyle>(() => {
    if (independent || typeof window === 'undefined') return initial;
    try {
      const saved = window.localStorage.getItem(TROVAN_MAP_STYLE_STORAGE_KEY);
      return valid(saved) ? saved : initial;
    } catch { return initial; }
  });
  useEffect(() => {
    if (independent) return;
    const sync = (e: Event) => {
      if (e instanceof StorageEvent && e.key !== TROVAN_MAP_STYLE_STORAGE_KEY) return;
      const next = e instanceof CustomEvent ? e.detail : (e as StorageEvent).newValue;
      if (valid(next)) setStyle(next);
    };
    window.addEventListener(eventName, sync);
    window.addEventListener('storage', sync);
    return () => { window.removeEventListener(eventName, sync); window.removeEventListener('storage', sync); };
  }, [independent]);
  const choose = useCallback((next: TrovanMapStyle) => {
    setStyle(next);
    if (independent) return;
    try { window.localStorage.setItem(TROVAN_MAP_STYLE_STORAGE_KEY, next); } catch { /* still usable in memory */ }
    window.dispatchEvent(new CustomEvent(eventName, { detail: next }));
  }, [independent]);
  return [style, choose] as const;
}

export function MapStyleToggle({ value, onChange }: { value: TrovanMapStyle; onChange: (next: TrovanMapStyle) => void }) {
  return <Box className="fleet-map-style" role="group" aria-label="Map appearance" data-testid="map-style-toggle">
    {(['clean', 'streets', 'satellite'] as const).map(key =>
      <Button key={key} size="small" aria-pressed={value === key} data-map-style={key}
        data-active={key === value} onClick={() => onChange(key)}>{trovanMapLayers[key].label}</Button>)}
  </Box>;
}
export const mapFloatingPanelSx: SxProps<Theme> = {
  bgcolor: '#172e38', color: '#fff', border: '1px solid #54666c', boxShadow: '0 2px 6px #14232d22',
};
// Preserve callers without drawing any decorative film over geographic data.
export function MapFilmOverlay(_props: { variant?: TrovanMapStyle }) { return null; }
