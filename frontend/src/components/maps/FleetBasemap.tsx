import { useEffect } from 'react';
import { useMap } from 'react-leaflet';
import L from 'leaflet';
import type { TrovanMapStyle } from './mapPresentation';
import { basemapAccess, credit, hostedStyleUrl, applyHostedDaylight, previewStyle } from './basemapPolicy';
import type { StyleSpecification } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-csp-worker.js?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import './mapPresentation.css';

// Geography only: no coordinates, customer identifiers or tracking tokens are
// taken from the application URL or sent as a referrer to the map provider.
export function FleetBasemap({ appearance = 'clean' }: { appearance?: TrovanMapStyle }) {
  const map = useMap();
  useEffect(() => {
    const credits = map.attributionControl?.getContainer();
    if (!credits) return;
    // Leaflet replaces all credit links when a layer finishes loading. Restore
    // only a displaced link, never a deliberate tab or click to another control.
    // WebKit does not emit focusout when a focused node is removed.
    let focused: HTMLAnchorElement | null = null;
    const onFocusIn = (event: FocusEvent) => {
      focused = event.target instanceof HTMLAnchorElement ? event.target : null;
    };
    const onFocusOut = (event: FocusEvent) => {
      const previous = event.target;
      queueMicrotask(() => {
        if (focused === previous && focused?.isConnected) focused = null;
      });
    };
    const observer = new MutationObserver(() => {
      if (!focused || focused.isConnected) return;
      const { href } = focused;
      focused = null;
      if (!credits.isConnected || document.activeElement !== document.body) return;
      Array.from(credits.querySelectorAll('a')).find(item => item.href === href)
        ?.focus({ preventScroll: true });
    });
    credits.addEventListener('focusin', onFocusIn);
    credits.addEventListener('focusout', onFocusOut);
    observer.observe(credits, { childList: true });
    return () => {
      observer.disconnect();
      credits.removeEventListener('focusin', onFocusIn);
      credits.removeEventListener('focusout', onFocusOut);
    };
  }, [map]);

  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    const host = map.getContainer();
    const localBuild = import.meta.env.DEV || import.meta.env.MODE === 'local' ||
      (import.meta.env.MODE === 'test' && import.meta.env.VITE_MOCK_PREVIEW === 'true');
    const access = basemapAccess(location.hostname, localBuild, import.meta.env.VITE_ESRI_BASEMAP_BROWSER_KEY);
    const status = L.DomUtil.create('div', 'fleet-basemap-notice');
    status.setAttribute('role', 'status');
    // Share Leaflet’s attribution stack so a wrapped credit cannot cover the warning.
    const control = new L.Control({ position: 'bottomright' });
    control.onAdd = () => status;
    control.addTo(map);
    let layer: L.Layer | undefined;
    const say = (state: string, message: string) => {
      if (signal.aborted) return;
      host.dataset.basemapState = state;
      status.textContent = message;
    };
    const unavailable = () => say('unavailable', 'Basemap unavailable');
    host.dataset.basemapAppearance = appearance;
    if (access.kind === 'unconfigured') say('unconfigured', 'Basemap not configured');
    else {
      say('loading', 'Loading map…');
      void (async () => {
        const [{ maplibreGL }, gl] = await Promise.all([import('@maplibre/maplibre-gl-leaflet'), import('maplibre-gl')]);
        if (signal.aborted) return;
        gl.setWorkerUrl(workerUrl);
        let style: StyleSpecification;
        if (access.kind === 'preview') style = previewStyle(appearance);
        else {
          const res = await fetch(hostedStyleUrl(appearance, access.key), {
            signal, credentials: 'omit', referrerPolicy: 'strict-origin',
          });
          if (!res.ok) throw new Error('Map style unavailable');
          const received: StyleSpecification = await res.json();
          if (received.version !== 8 || !Array.isArray(received.layers) || !received.sources) throw new Error('Map style unavailable');
          style = appearance === 'clean' ? applyHostedDaylight(received) : received;
        }
        if (signal.aborted) return;
        const view = maplibreGL({ style, interactive: false, fadeDuration: 0,
          transformRequest: url => ({ url, referrerPolicy: 'strict-origin' }),
        });
        // maplibre-gl-leaflet 0.1.4 queues an uncancellable frame on both resize
        // and zoom. Scope the replacement to this layer: a style change or
        // navigation can remove it before that frame gets to read the map.
        const adapter = view as L.MaplibreGL & {
          _transitionEnd(): void;
          _resizeContainer(): void;
          _zoomEnd(): void;
        };
        let frame: number | undefined;
        const cancelFrame = () => {
          if (frame !== undefined) cancelAnimationFrame(frame);
          frame = undefined;
        };
        adapter._transitionEnd = () => {
          cancelFrame();
          frame = requestAnimationFrame(() => {
            frame = undefined;
            if (signal.aborted || !map.hasLayer(view)) return;
            adapter._resizeContainer();
            view.getMaplibreMap().resize();
            adapter._zoomEnd();
          });
        };
        view.once('remove', cancelFrame);
        layer = view;
        try {
          view.addTo(map);
        } catch (error) {
          // Leaflet registers the layer before WebGL creation. If creation
          // fails, the adapter's normal teardown dereferences a missing map.
          // Unregister this layer so later pan, style or tab changes still work.
          if (!view.getMaplibreMap()) view.onRemove = () => { view.getContainer()?.remove(); return view; };
          if (map.hasLayer(view)) map.removeLayer(view);
          layer = undefined;
          throw error;
        }
        const renderer = view.getMaplibreMap();
        let failed = false;
        renderer.on('error', () => { failed = true; unavailable(); });
        renderer.on('webglcontextlost', unavailable);
        renderer.on('idle', () => {
          if (renderer.areTilesLoaded() && !failed) say('ready', '');
        });
      })().catch(() => { if (!signal.aborted) unavailable(); });
    }
    map.attributionControl?.addAttribution(credit);
    return () => {
      abort.abort();
      if (layer && map.hasLayer(layer)) map.removeLayer(layer);
      control.remove(); map.attributionControl?.removeAttribution(credit);
      delete host.dataset.basemapState; delete host.dataset.basemapAppearance;
    };
  }, [map, appearance]);
  return null;
}
