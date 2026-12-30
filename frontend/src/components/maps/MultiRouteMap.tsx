import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { MapContainer, Marker, Polygon, Polyline, Popup, useMap, useMapEvents } from 'react-leaflet';
import { FleetBasemap } from './FleetBasemap';
import { FleetVehicleMarker } from './FleetVehicleMarker';
import { truckBadgeSize, type FleetMapVehicle } from './fleetIdentity';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Box, Button, Chip, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { trovanColors } from '../../theme/designTokens';
import { isPointInsidePolygon, type MapPoint } from './mapAreaSelection';
import {
  MapStyleToggle,
  mapFloatingPanelSx,
  usePersistedTrovanMapStyle,
  type TrovanMapStyle,
} from './mapPresentation';

import icon from 'leaflet/dist/images/marker-icon.png';
import iconShadow from 'leaflet/dist/images/marker-shadow.png';

const DefaultIcon = L.icon({
  iconUrl: icon,
  shadowUrl: iconShadow,
  iconSize: [25, 41],
  iconAnchor: [12, 41],
});

L.Marker.prototype.options.icon = DefaultIcon;

type MapRenderLevel = 'overview' | 'context' | 'detail';
type StopImportance = 'normal' | 'late-risk' | 'exception' | 'blocking';

const DENSE_ROUTE_DAY_STOP_THRESHOLD = 60;
const VERY_DENSE_ROUTE_DAY_STOP_THRESHOLD = 100;
const LOW_ZOOM_MARKER_BUDGET = 40;

const escapeHtml = (value: string | number) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');


const createClusterIcon = ({
  color,
  count,
  label,
  muted = false,
}: {
  color: string;
  count: number;
  label: string;
  muted?: boolean;
}) =>
  L.divIcon({
    className: 'custom-route-cluster-marker',
    html: `
      <div
        aria-hidden="true"
        data-testid="routing-route-cluster-marker"
        data-route-label="${escapeHtml(label)}"
        style="
          min-width: 52px;
          height: 34px;
          border-radius: 10px;
          border: 2px solid ${color};
          background: #fff8f1;
          color: #241712;
          display: inline-flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 0;
          font-family: inherit;
          font-weight: 800;
          line-height: 1;
          cursor: pointer;
          opacity: ${muted ? 0.76 : 1};
          box-shadow: 0 2px 5px rgba(36, 23, 18, 0.16);
        "
      >
        <span style="font-size: 12px; letter-spacing: 0;">${escapeHtml(label)}</span>
        <span style="font-size: 11px; letter-spacing: 0;">${count} stops</span>
      </div>
    `,
    iconSize: [58, 36],
    iconAnchor: [29, 18],
  });

const createNearbyStopIcon = (count: number, color: string) =>
  L.divIcon({
    className: 'custom-nearby-stop-marker',
    html: `<div data-testid="routing-nearby-stop-marker" aria-hidden="true" style="width:36px;height:36px;border-radius:50%;border:2px solid #FFF8F1;background:${color};color:#FFF8F1;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;box-shadow:0 3px 8px rgba(36,23,18,.18)">${count}</div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
  });

// Leaflet positions a truck by the bottom tip, but a stop by its center.
// Move only the numbered badge, never the underlying stop or GPS point.
function stopBadgeLayout(zoom: number, vehicles: FleetMapVehicle[]) {
  const project = (point: MapPoint) =>
    L.CRS.EPSG3857.latLngToPoint(L.latLng(point.lat, point.lng), zoom).round();
  const { size: [width, height] } = truckBadgeSize(zoom);
  type Target = { x: number; y: number; w: number; h: number };
  const cell = Math.max(width, height, 40) + 4;
  const occupied = new Map<string, Target[]>();
  const reserve = (target: Target) => {
    const key = Math.floor(target.x / cell) + ':' + Math.floor(target.y / cell);
    const bucket = occupied.get(key);
    if (bucket) bucket.push(target);
    else occupied.set(key, [target]);
  };
  for (const vehicle of vehicles) {
    if (!vehicle.currentLocation) continue;
    const point = project(vehicle.currentLocation);
    reserve({ x: point.x, y: point.y - height / 2, w: width, h: height });
  }
  const offsets = [[0, 0], [0, 24], [24, 0], [-24, 0], [0, -24],
    [32, 24], [-32, 24], [32, -24], [-32, -24], [0, 44], [44, 0], [-44, 0], [0, -44]];
  return (stop: MapPoint, size: number) => {
    const point = project(stop);
    // Bound displacement in a dense yard; the stop picker remains independent.
    const [dx, dy] = offsets.find(([x, y]) => {
      const col = Math.floor((point.x + x) / cell);
      const row = Math.floor((point.y + y) / cell);
      for (let i = col - 1; i <= col + 1; i++) {
        for (let j = row - 1; j <= row + 1; j++) {
          if (occupied.get(i + ':' + j)?.some(other =>
            Math.abs(point.x + x - other.x) < (size + other.w) / 2 + 3 &&
            Math.abs(point.y + y - other.y) < (size + other.h) / 2 + 3)) return false;
        }
      }
      return true;
    }) ?? offsets[0];
    reserve({ x: point.x + dx, y: point.y + dy, w: size, h: size });
    return { dx, dy };
  };
}

function badgeLeader(target: number, dx: number, dy: number, markerColor: string) {
  if (!dx && !dy) return '';
  const center = target / 2;
  return `<svg aria-hidden="true" width="${target}" height="${target}"
    style="position:absolute;inset:0;z-index:-1;overflow:visible;pointer-events:none">
    <line x1="${center}" y1="${center}" x2="${center - dx}" y2="${center - dy}"
      stroke="${markerColor}" stroke-width="2"/>
    <circle cx="${center - dx}" cy="${center - dy}" r="3" fill="${markerColor}" stroke="white"/>
  </svg>`;
}

const createStopIcon = ({
  place,
  index,
  color,
  compact = false,
  muted = false,
  selected = false,
  routeFocus,
  importance,
  role,
}: {
  place: (size: number) => { dx: number; dy: number };
  index: number;
  color: string;
  compact?: boolean;
  muted?: boolean;
  selected?: boolean;
  routeFocus: 'selected' | 'muted' | 'default';
  importance: StopImportance;
  role: 'start' | 'end' | 'stop';
}) => {
  const isImportant = importance !== 'normal';
  const baseSize = selected ? (compact ? 23 : 31) : compact ? 17 : 26;
  const size = isImportant ? Math.max(baseSize, selected ? 33 : 29) : baseSize;
  const issueColor =
    importance === 'blocking' || importance === 'exception'
      ? '#b42318'
      : importance === 'late-risk'
        ? '#9a6700'
        : color;
  const markerColor = isImportant ? issueColor : color;
  const target = Math.max(26, size);
  const { dx, dy } = place(target);
  const center = target / 2;
  const leader = badgeLeader(target, dx, dy, markerColor);
  return L.divIcon({
    className: 'custom-stop-marker',
    html: `
      ${leader}
      <div
        data-testid="routing-stop-marker"
        aria-hidden="true"
        data-route-focus="${routeFocus}"
        data-stop-importance="${importance}"
        data-stop-role="${role}"
        style="
        background: ${markerColor};
        position: relative;
        top: ${(target - size) / 2}px;
        left: ${(target - size) / 2}px;
        width: ${size}px;
        height: ${size}px;
        border-radius: 50%;
        border: ${isImportant ? 3 : selected ? 3 : compact ? 1.5 : 2}px solid #FFF8F1;
        box-shadow: ${selected ? `0 0 0 3px ${color}38, 0 7px 14px rgba(65, 42, 24, 0.18)` : isImportant ? '0 0 0 3px rgba(180, 35, 24, 0.18)' : '0 4px 9px rgba(65, 42, 24, 0.12)'};
        display: flex;
        align-items: center;
        justify-content: center;
        color: #FFF8F1;
        font-weight: 700;
        font-size: ${compact ? 8 : 12}px;
        line-height: 1;
        opacity: ${muted ? 0.3 : 1};
      ">
        ${index + 1}
        ${
          isImportant
            ? `<span data-testid="routing-exception-marker" aria-hidden="true" style="position:absolute; transform:translate(11px,-11px); width:13px; height:13px; border-radius:50%; background:#fff8f1; color:${issueColor}; border:1px solid ${issueColor}; display:flex; align-items:center; justify-content:center; font-size:9px; font-weight:900;">!</span>`
            : ''
        }
      </div>
    `,
    iconSize: [target, target],
    iconAnchor: [center - dx, center - dy],
    popupAnchor: [dx, dy - center],
  });
};

interface RouteData {
  id: string;
  color: string;
  polyline?: { coordinates?: [number, number][]; kind?: 'road' | 'sequence' } | null;
  hasException?: boolean;
  vehicle?: FleetMapVehicle;
  driver?: {
    firstName: string;
    lastName: string;
  };
  status: string;
  totalDistanceKm?: number;
  totalDurationMinutes?: number;
  eta?: string;
  jobCount: number;
  stops?: Array<{
    lat: number;
    lng: number;
    address: string;
    type: 'pickup' | 'delivery';
    status?: string;
    priority?: string;
    isLocked?: boolean;
    hasException?: boolean;
    isLateRisk?: boolean;
    isBlocking?: boolean;
  }>;
}

export type MapDisplayMode = 'selected' | 'all' | 'density' | 'exceptions';

interface MultiRouteMapProps {
  showStopSelector?: boolean;
  overviewMode?: boolean;
  defaultMapStyle?: TrovanMapStyle;
  independentView?: boolean;
  independentScopeKey?: string;
  standaloneVehicles?: FleetMapVehicle[];
  routes: RouteData[];
  height?: string;
  showLegend?: boolean;
  selectedRouteId?: string | null;
  onRouteSelect?: (routeId: string | null) => void;
  displayMode?: MapDisplayMode;
  selectableJobs?: Array<MapPoint & { id: string; label: string; priority?: string }>;
  selectedJobIds?: string[];
  onAreaSelectionChange?: (jobIds: string[]) => void;
}

const createUnassignedJobIcon = (label: string, selected: boolean, { dx, dy }: { dx: number; dy: number }) =>
  L.divIcon({
    className: 'custom-unassigned-job-marker',
    html: `${badgeLeader(26, dx, dy, selected ? '#B97129' : '#6B7280')}<div data-testid="routing-unassigned-map-marker" title="${escapeHtml(label)}" style="position:relative;width:${selected ? 25 : 19}px;height:${selected ? 25 : 19}px;border-radius:50%;background:${selected ? '#B97129' : '#6B7280'};border:3px solid #FFF8F1;box-shadow:${selected ? '0 0 0 4px rgba(185,113,41,.25)' : '0 3px 8px rgba(36,23,18,.22)'}"></div>`,
    iconSize: [26, 26],
    iconAnchor: [13 - dx, 13 - dy],
  });

function AreaSelectionController({
  enabled,
  onChange,
  onComplete,
}: {
  enabled: boolean;
  onChange: (points: MapPoint[]) => void;
  onComplete: (points: MapPoint[]) => void;
}) {
  const pointsRef = useRef<MapPoint[]>([]);
  const drawingRef = useRef(false);
  const map = useMapEvents({
    mousedown: (event) => {
      if (!enabled) return;
      drawingRef.current = true;
      pointsRef.current = [{ lat: event.latlng.lat, lng: event.latlng.lng }];
      onChange(pointsRef.current);
    },
    mousemove: (event) => {
      if (!enabled || !drawingRef.current) return;
      const nextPoint = { lat: event.latlng.lat, lng: event.latlng.lng };
      const previousPoint = pointsRef.current.at(-1);
      if (previousPoint && Math.abs(previousPoint.lat - nextPoint.lat) + Math.abs(previousPoint.lng - nextPoint.lng) < 0.0004) return;
      pointsRef.current = [...pointsRef.current, nextPoint];
      onChange(pointsRef.current);
    },
    mouseup: () => {
      if (!enabled || !drawingRef.current) return;
      drawingRef.current = false;
      onComplete(pointsRef.current);
    },
  });

  useEffect(() => {
    if (enabled) map.dragging.disable();
    else map.dragging.enable();
    return () => {
      map.dragging.enable();
    };
  }, [enabled, map]);

  return null;
}

function FitBounds({ routes, standaloneVehicles, independentView, independentScopeKey }: {
  routes: RouteData[]; standaloneVehicles: FleetMapVehicle[]; independentView: boolean; independentScopeKey?: string;
}) {
  const map = useMap();
  const lastScope = useRef<string>();

  useEffect(() => {
    const allPoints: [number, number][] = [];

    routes.forEach((route) => {
      if (route.vehicle?.currentLocation) {
        allPoints.push([route.vehicle.currentLocation.lat, route.vehicle.currentLocation.lng]);
      }

      route.stops?.forEach((stop) => {
        allPoints.push([stop.lat, stop.lng]);
      });

      route.polyline?.coordinates?.forEach((coord: [number, number]) => {
        allPoints.push([coord[1], coord[0]]);
      });
    });

    for (const vehicle of standaloneVehicles) {
      if (vehicle.currentLocation) allPoints.push([vehicle.currentLocation.lat, vehicle.currentLocation.lng]);
    }
    // A new telemetry sample must not yank the operator away from street detail.
    const scope = independentScopeKey ?? JSON.stringify([routes.map(r => r.id).sort(), standaloneVehicles.map(v => v.id).sort()]);
    if (independentView && scope === lastScope.current) return;
    if (allPoints.length > 0) {
      lastScope.current = scope;
      map.fitBounds(L.latLngBounds(allPoints), {
        animate: false,
        padding: [38, 38],
        maxZoom: 14,
      });
    }

  }, [routes, standaloneVehicles, independentView, independentScopeKey, map]);

  return null;
}

function MapZoomObserver({
  onZoomChange,
}: {
  onZoomChange: (zoom: number) => void;
}) {
  const map = useMapEvents({
    zoomend: () => onZoomChange(map.getZoom()),
  });

  useEffect(() => {
    onZoomChange(map.getZoom());
    const resize = new ResizeObserver(() => map.invalidateSize({ pan: false, animate: false }));
    resize.observe(map.getContainer());
    return () => resize.disconnect();
  }, [map, onZoomChange]);

  return null;
}

const EMPTY_VEHICLES: FleetMapVehicle[] = [];

export default function MultiRouteMap({
  routes,
  height = '600px',
  showLegend = true,
  selectedRouteId,
  onRouteSelect,
  displayMode = 'all',
  selectableJobs = [],
  selectedJobIds = [],
  onAreaSelectionChange,
  defaultMapStyle,
  independentView = false,
  independentScopeKey,
  standaloneVehicles = EMPTY_VEHICLES,
  overviewMode = false,
  showStopSelector = false,
}: MultiRouteMapProps) {
  const mapRef = useRef<L.Map | null>(null);
  const stopMarkers = useRef(new Map<string, L.Marker>());
  const [selectedStopKey, setSelectedStopKey] = useState('');
  const [internalSelectedRoute, setInternalSelectedRoute] = useState<string | null>(null);
  const [zoom, setZoom] = useState(12);
  const [mapStyle, setMapStyle] = usePersistedTrovanMapStyle(defaultMapStyle, independentView);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);
  const [isDrawingArea, setIsDrawingArea] = useState(false);
  const [selectionPolygon, setSelectionPolygon] = useState<MapPoint[]>([]);
  const selectedJobIdSet = useMemo(() => new Set(selectedJobIds), [selectedJobIds]);
  const selectedRoute = selectedRouteId ?? internalSelectedRoute;
  const vehicleAssignments = useMemo(() => {
    const groups = new Map<string, RouteData[]>();
    for (const route of routes) {
      if (!route.vehicle?.currentLocation || (displayMode === 'exceptions' && !route.hasException && route.id !== selectedRoute)) continue;
      const group = groups.get(route.vehicle.id);
      if (group) group.push(route); else groups.set(route.vehicle.id, [route]);
    }
    return groups;
  }, [displayMode, routes, selectedRoute]);
  const boundsRoutes = useMemo(() => {
    const focused = displayMode === 'selected' && selectedRoute
      ? routes.filter((route) => route.id === selectedRoute)
      : [];
    return focused.length ? focused : routes;
  }, [displayMode, routes, selectedRoute]);
  const defaultCenter: [number, number] = [37.7749, -122.4194];
  const totalStops = useMemo(
    () => routes.reduce((count, route) => count + (route.stops?.length || route.jobCount || 0), 0),
    [routes],
  );
  const isDenseRouteDay = totalStops >= DENSE_ROUTE_DAY_STOP_THRESHOLD;
  const isVeryDenseRouteDay = totalStops >= VERY_DENSE_ROUTE_DAY_STOP_THRESHOLD;

  const renderLevel: MapRenderLevel = useMemo(() => {
    if (displayMode === 'density' || displayMode === 'exceptions') return 'overview';
    if (zoom >= 13) return 'detail';
    if (zoom <= 10) return 'overview';
    if (isVeryDenseRouteDay && (displayMode === 'selected' || displayMode === 'all')) {
      return 'overview';
    }
    if (zoom >= 11 && zoom <= 12) return 'context';
    return isDenseRouteDay ? 'context' : 'detail';
  }, [displayMode, isDenseRouteDay, isVeryDenseRouteDay, zoom]);

  const selectRoute = (routeId: string) => {
    setSelectedStopKey('');
    const nextRouteId = selectedRoute === routeId ? null : routeId;
    setInternalSelectedRoute(nextRouteId);
    onRouteSelect?.(nextRouteId);
  };

  const getMapCenter = (): [number, number] => {
    if (routes.length === 0) {
      const firstFix = standaloneVehicles.find(v => v.currentLocation)?.currentLocation;
      return firstFix ? [firstFix.lat, firstFix.lng] : defaultCenter;
    }
    const firstRoute = routes[0];
    if (firstRoute.vehicle?.currentLocation) {
      return [firstRoute.vehicle.currentLocation.lat, firstRoute.vehicle.currentLocation.lng];
    }
    if (firstRoute.stops?.length) {
      return [firstRoute.stops[0].lat, firstRoute.stops[0].lng];
    }
    return defaultCenter;
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'planned':
      case 'draft':
        return 'success';
      case 'assigned':
      case 'ready_for_dispatch':
      case 'in_progress':
        return 'primary';
      case 'completed':
        return 'default';
      case 'cancelled':
        return 'warning';
      default:
        return 'default';
    }
  };
  const formatDistance = (distanceKm?: number) => {
    if (!Number.isFinite(distanceKm)) return 'N/A';
    const safeDistance = Number(distanceKm);
    return `${(safeDistance * 0.621371).toFixed(1)} mi`;
  };
  const routeLabel = (route: RouteData) =>
    route.vehicle?.licensePlate ||
    (route.driver ? `${route.driver.firstName} ${route.driver.lastName}` : `Route ${route.id.slice(-4)}`);
  const routeCentroid = (route: RouteData): [number, number] => {
    const points = route.stops?.length
      ? route.stops.map((stop) => [stop.lat, stop.lng] as [number, number])
      : route.vehicle?.currentLocation
        ? [[route.vehicle.currentLocation.lat, route.vehicle.currentLocation.lng] as [number, number]]
        : [defaultCenter];
    const lat = points.reduce((sum, point) => sum + point[0], 0) / points.length;
    const lng = points.reduce((sum, point) => sum + point[1], 0) / points.length;
    return [lat, lng];
  };
  const stopImportance = (stop: NonNullable<RouteData['stops']>[number]): StopImportance => {
    const status = String(stop.status || '').toLowerCase();
    if (stop.isBlocking || stop.hasException || /exception|failed|blocked|unresolved/.test(status)) return 'exception';
    if (stop.isLateRisk || /late|risk/.test(status)) return 'late-risk';
    return 'normal';
  };

  const placeStop = stopBadgeLayout(zoom, [
    ...standaloneVehicles,
    ...(displayMode === 'density' ? [] : Array.from(vehicleAssignments.values(), matches => matches[0].vehicle!)),
  ]);
  const stopOptions = routes.flatMap(route => (route.stops || []).map((stop, index) => ({
    key: JSON.stringify([route.id, index]), routeId: route.id, stop,
    label: `${routeLabel(route)} stop ${index + 1} — ${stop.address}`,
  })));
  const selectedStop = stopOptions.find(option => option.key === selectedStopKey && option.routeId === selectedRoute);
  useEffect(() => {
    if (!showStopSelector || !selectedStopKey) return;
    // Splitting a group mounts new markers. React-Leaflet unbinds their
    // popups during Strict Mode's effect replay, so open after that commit.
    const frame = requestAnimationFrame(() => {
      stopMarkers.current.get(selectedStopKey)?.openPopup();
    });
    return () => cancelAnimationFrame(frame);
  }, [showStopSelector, selectedStopKey, renderLevel]);

  return (
    <>
    {showStopSelector ? (
      <Box sx={{ p: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>
        <TextField
          select
          fullWidth
          size="small"
          label="Find a map stop"
          SelectProps={{ displayEmpty: true }}
          InputLabelProps={{ shrink: true }}
          value={selectedStop?.key || ''}
          disabled={stopOptions.length === 0}
          onChange={event => {
            const option = stopOptions.find(item => item.key === event.target.value);
            mapRef.current?.closePopup();
            setSelectedStopKey(option?.key || '');
            if (!option) {
              return;
            }
            setInternalSelectedRoute(option.routeId);
            onRouteSelect?.(option.routeId);
            mapRef.current?.setView([option.stop.lat, option.stop.lng], 16, { animate: false });
          }}
        >
          <MenuItem value="">{stopOptions.length ? 'Select a stop to view on the map' : 'No mapped stops available'}</MenuItem>
          {stopOptions.map(option => <MenuItem key={option.key} value={option.key} sx={{ whiteSpace: 'normal', minHeight: 44 }}>{option.label}</MenuItem>)}
        </TextField>
        <Typography role="status" variant="body2" color="text.secondary" sx={{ mt: selectedStop ? 1 : 0 }}>
          {selectedStop ? `${selectedStop.label} · ${selectedStop.stop.type}` : ''}
        </Typography>
      </Box>
    ) : null}
    <Box
      sx={{
        position: 'relative',
        height,
        // Keep planning controls out of the map's hit area. Jobs under an
        // overlay cannot be clicked even if the pin itself is large enough.
        ...(selectableJobs.length > 0 && {
          display: 'flex', flexDirection: 'column',
          '& .leaflet-container': { flex: '1 1 0', minHeight: 0 },
          '& .fleet-map-style': { position: 'static', maxWidth: '100%',
            '& button[aria-pressed=true].MuiButton-root': { color: '#fff' } },
        }),
        // Leaflet panes are zero-sized positioning origins. CSS filters on the
        // pane can clip its SVG children and make valid route paths disappear.
        '& .leaflet-overlay-pane, & .leaflet-overlay-pane path': { filter: 'none' },
        '& .leaflet-tile': {
          imageRendering: 'auto',
        },
        '& .leaflet-control-zoom': {
          display: selectableJobs.length ? 'none' : undefined,
          border: '1px solid rgba(60,64,67,0.18)',
          boxShadow: '0 1px 4px rgba(60,64,67,0.24)',
        },
        '& .custom-unassigned-job-marker': { display: 'grid', placeItems: 'center' },
        '& .leaflet-control-zoom a': {
          color: '#3C4043',
          backgroundColor: '#FFFFFF',
          borderBottomColor: 'rgba(60,64,67,0.14)',
          fontWeight: 700,
        },
        '& .leaflet-control-zoom a:hover': {
          backgroundColor: '#F8F9FA',
        },
      }}
      className="trovan-map"
      data-map-presentation={overviewMode ? 'overview' : 'detailed'}
    >
      <Box
        data-testid="routing-map-render-level"
        data-render-level={renderLevel}
        data-total-stops={totalStops}
        data-marker-budget={LOW_ZOOM_MARKER_BUDGET}
        sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0, pointerEvents: 'none' }}
      />
      {showLegend && routes.length > 0 ? (
        <Paper
          sx={{
            ...mapFloatingPanelSx,
            position: 'absolute',
            top: 16,
            right: 16,
            zIndex: 1000,
            p: 1.65,
            maxHeight: '420px',
            overflowY: 'auto',
            minWidth: '280px',
          }}
        >
          <Typography variant="h6" gutterBottom>
            Active Routes ({routes.length})
          </Typography>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.9 }}>
            {routes.map((route) => (
              <Box
                key={route.id}
                role="button"
                tabIndex={0}
                aria-pressed={selectedRoute === route.id}
                aria-label={`Select route ${route.id}`}
                sx={{
                  p: 1.2,
                  borderRadius: 1.25,
                  border: '1px solid',
                  borderColor:
                    selectedRoute === route.id
                      ? alpha(route.color, 0.4)
                      : trovanColors.utility.border,
                  bgcolor:
                    selectedRoute === route.id
                      ? alpha(route.color, 0.14)
                      : alpha(trovanColors.black[950], 0.26),
                  cursor: 'pointer',
                  transition: 'all 0.18s ease',
                  '&:hover': {
                    bgcolor: alpha(route.color, 0.06),
                  },
                }}
                onClick={() => selectRoute(route.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    selectRoute(route.id);
                  }
                }}
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.45 }}>
                  <Box
                    sx={{
                      width: 14,
                      height: 14,
                      borderRadius: '50%',
                      bgcolor: route.color,
                      border: '2px solid #FFF8F1',
                      boxShadow: `0 4px 14px ${alpha(route.color, 0.24)}`,
                    }}
                  />
                  <Typography variant="body2" fontWeight={600}>
                    {route.vehicle
                      ? `${route.vehicle.make} ${route.vehicle.model}`
                      : `Route #${route.id.slice(0, 8)}`}
                  </Typography>
                  <Chip label={route.status.replace(/_/g, ' ')} size="small" color={getStatusColor(route.status) as never} />
                </Box>
                <Typography variant="caption" color="text.secondary" display="block">
                  {route.driver
                    ? `Driver: ${route.driver.firstName} ${route.driver.lastName}`
                    : 'No driver assigned'}
                </Typography>
                <Typography variant="caption" color="text.secondary" display="block">
                  Stops: {route.jobCount} | Distance: {formatDistance(route.totalDistanceKm)}
                </Typography>
                {route.eta ? (
                  <Typography variant="caption" color="text.secondary" display="block">
                    ETA: {new Date(route.eta).toLocaleTimeString()}
                  </Typography>
                ) : null}
              </Box>
            ))}
          </Box>
        </Paper>
      ) : null}

      {!selectableJobs.length && !overviewMode && <MapStyleToggle value={mapStyle} onChange={setMapStyle} />}
      {selectableJobs.length ? (
        <Paper
          sx={{
            order: 1, flexShrink: 0, display: 'flex', gap: .5, alignItems: 'center',
            flexWrap: 'wrap', px: .75, py: .5,
            bgcolor: '#FFFFFF',
            borderTop: '1px solid #D8DDE3', borderRadius: 0, boxShadow: 'none',
          }}
        >
          {!overviewMode && <MapStyleToggle value={mapStyle} onChange={setMapStyle} />}
          <Stack direction="row">
            <Button aria-label="Zoom in" disabled={zoom >= (mapRef.current?.getMaxZoom() ?? Infinity)}
              sx={{ minWidth: 36, fontSize: 20, lineHeight: 1.2 }}
              onClick={event => mapRef.current?.zoomIn(event.shiftKey ? 3 : 1)}>+</Button>
            <Button aria-label="Zoom out" disabled={zoom <= (mapRef.current?.getMinZoom() ?? 0)}
              sx={{ minWidth: 36, fontSize: 20, lineHeight: 1.2 }}
              onClick={event => mapRef.current?.zoomOut(event.shiftKey ? 3 : 1)}>−</Button>
          </Stack>
          <Stack direction="row" spacing={0.75} alignItems="center">
            <Button
              size="small"
              variant={isDrawingArea ? 'contained' : 'text'}
              sx={{ color: isDrawingArea ? '#FFFFFF' : '#172332' }}
              data-testid="routing-map-draw-area"
              aria-pressed={isDrawingArea}
              onClick={() => {
                setSelectionPolygon([]);
                setIsDrawingArea((current) => !current);
              }}
            >
              {isDrawingArea ? 'Drag around jobs' : 'Draw area'}
            </Button>
            {selectedJobIds.length ? (
              <Button
                size="small"
                data-testid="routing-map-clear-area"
                onClick={() => {
                  setSelectionPolygon([]);
                  onAreaSelectionChange?.([]);
                }}
              >
                Clear {selectedJobIds.length}
              </Button>
            ) : null}
          </Stack>
        </Paper>
      ) : null}

      <MapContainer
        ref={mapRef}
        attributionControl
        // Leaflet retains a fading popup for 200 ms. Stop selection must replace it immediately.
        fadeAnimation={!showStopSelector}
        center={getMapCenter()}
        zoom={12}
        style={{ height: '100%', width: '100%' }}
        className="z-0"
      >
        <FleetBasemap appearance={overviewMode ? 'clean' : mapStyle} />
        {standaloneVehicles.map(vehicle => vehicle.currentLocation ? (
          <FleetVehicleMarker key={vehicle.id} vehicle={vehicle} fix={vehicle.currentLocation} color="#4d616c"
            routeLabel={vehicle.routeAssignments?.length ? `${vehicle.routeAssignments.length} route assignments` : undefined}
            zoom={zoom} now={now}>
            {vehicle.routeAssignments?.map(item => <div key={item.id}>Route {item.id} · {item.status.replace(/_/g, ' ')}</div>)}
          </FleetVehicleMarker>
        ) : null)}
        <MapZoomObserver onZoomChange={setZoom} />
        <AreaSelectionController
          enabled={isDrawingArea}
          onChange={setSelectionPolygon}
          onComplete={(polygon) => {
            setSelectionPolygon(polygon);
            setIsDrawingArea(false);
            if (polygon.length < 3) {
              onAreaSelectionChange?.([]);
              return;
            }
            onAreaSelectionChange?.(
              selectableJobs
                .filter((job) => isPointInsidePolygon(job, polygon))
                .map((job) => job.id),
            );
          }}
        />
        {selectionPolygon.length >= 2 ? (
          <Polygon
            positions={selectionPolygon.map((point) => [point.lat, point.lng])}
            pathOptions={{ color: '#B97129', fillColor: '#B97129', fillOpacity: 0.16, weight: 3 }}
          />
        ) : null}
        {selectableJobs.map((job) => (
          <Marker
            key={`unassigned-${job.id}`}
            title={`Unassigned job: ${job.label}`}
            position={[job.lat, job.lng]}
            icon={createUnassignedJobIcon(job.label, selectedJobIdSet.has(job.id), placeStop(job, 26))}
            zIndexOffset={selectedJobIdSet.has(job.id) ? 800 : 300}
          >
            <Popup>
              <Typography variant="subtitle2" sx={{ fontWeight: 800 }}>{job.label}</Typography>
              <Typography variant="caption">Unassigned{job.priority ? ` • ${job.priority} priority` : ''}</Typography>
            </Popup>
          </Marker>
        ))}

        {routes.map((route) => {
          const hasSelectedRoute = Boolean(selectedRoute);
          const isRouteSelected = selectedRoute === route.id;
          const isExceptionOnlyHidden = displayMode === 'exceptions' && !route.hasException && !isRouteSelected;
          const isSelectedModeMuted = displayMode === 'selected' && hasSelectedRoute && !isRouteSelected;
          const isDensityMode = displayMode === 'density';
          const isOverview = renderLevel === 'overview';
          const isContext = renderLevel === 'context';
          const isDetail = renderLevel === 'detail';
          const stops = route.stops || [];
          const importantStops = stops.filter((stop) => stopImportance(stop) !== 'normal');
          const isRouteMuted = isExceptionOnlyHidden || isSelectedModeMuted || (hasSelectedRoute && !isRouteSelected && displayMode !== 'all');
          const simplifyUnrelated =
            (displayMode === 'selected' && hasSelectedRoute && !isRouteSelected) ||
            isExceptionOnlyHidden ||
            (displayMode === 'all' && isOverview) ||
            isDensityMode;
          const shouldClusterRoute =
            stops.length > 0 &&
            (
              (displayMode === 'selected' && hasSelectedRoute && !isRouteSelected && !isDetail) ||
              (displayMode === 'all' && !isDetail && totalStops > LOW_ZOOM_MARKER_BUDGET) ||
              isDensityMode
            );
          const routeLineWeight = isRouteSelected
            ? 5.4
            : simplifyUnrelated
              ? isDensityMode ? 1.3 : 0.9
              : isDensityMode
                ? 1.7
                : isRouteMuted
                  ? 2
                  : 3;
          const routeLineOpacity = isRouteSelected
            ? 1
            : isExceptionOnlyHidden
              ? 0.05
              : simplifyUnrelated
                ? isDensityMode ? 0.26 : 0.1
                : isDensityMode
                  ? 0.42
                  : isRouteMuted
                    ? 0.22
                    : 0.82;
          const visibleStops = (() => {
            if (displayMode === 'exceptions') return importantStops;
            if (isDensityMode) return importantStops;
            if (displayMode === 'selected' && hasSelectedRoute) {
              if (isRouteSelected) return stops;
              return isDetail ? importantStops : importantStops;
            }
            if (displayMode === 'all' && !isDetail && totalStops > LOW_ZOOM_MARKER_BUDGET) {
              return importantStops;
            }
            if (isContext && totalStops > LOW_ZOOM_MARKER_BUDGET) {
              return stops.filter((stop, index) => stopImportance(stop) !== 'normal' || index === 0 || index === stops.length - 1);
            }
            return stops;
          })();
          // On the compact Dispatch map, nearby stop pins otherwise cover one
          // another. Keep the individual stops in the selector and reveal their
          // pins again once the operator zooms in or selects a specific stop.
          const nearbyStopGroups: number[][] = [];
          if (showStopSelector && zoom < 15 && !selectedStopKey) {
            const groups: Array<{ indices: number[]; point: L.Point }> = [];
            visibleStops.forEach((stop) => {
              const point = L.CRS.EPSG3857.latLngToPoint(L.latLng(stop.lat, stop.lng), zoom);
              const group = groups.find(({ point: origin }) => origin.distanceTo(point) < 48);
              if (group) group.indices.push(stops.indexOf(stop));
              else groups.push({ indices: [stops.indexOf(stop)], point });
            });
            nearbyStopGroups.push(...groups.filter((group) => group.indices.length > 1).map((group) => group.indices));
          }
          const groupedStopIndexes = new Set(nearbyStopGroups.flat());
          const routeFocus = isRouteSelected ? 'selected' : isRouteMuted || shouldClusterRoute ? 'muted' : 'default';
          const routeIsHiddenForExceptions = displayMode === 'exceptions' && !route.hasException && !isRouteSelected;
          const routePath: [number, number][] = route.polyline?.coordinates?.map(([lng, lat]) => [lat, lng]) || [];
          const assignments = route.vehicle ? vehicleAssignments.get(route.vehicle.id) || [] : [];
          const markerOwner = assignments.find(r => r.id === selectedRoute) || assignments[0];
          const multipleAssignments = assignments.length > 1;

          return (
          <div
            key={route.id}
            data-route-id={route.id}
            data-route-focus={routeFocus}
            data-route-simplified={simplifyUnrelated ? 'true' : 'false'}
            data-map-display-mode={displayMode}
            data-map-render-level={renderLevel}
          >
            {routePath.length >= 2 && !routeIsHiddenForExceptions ? (<>
              <Polyline positions={routePath} color="#ffffff" weight={routeLineWeight + 3}
                opacity={routeLineOpacity} interactive={false} lineCap="round" lineJoin="round"
                dashArray={route.polyline?.kind === 'sequence' ? '8 6' : undefined} className="fleet-route-outline" />
              <Polyline
                positions={routePath}
                color={route.color}
                weight={routeLineWeight}
                opacity={routeLineOpacity}
                dashArray={route.polyline?.kind === 'sequence' ? '8 6' : undefined}
                lineCap="round"
                lineJoin="round"
                className={
                  isRouteSelected
                    ? `trovan-route-line route-line-${route.id} is-selected`
                    : simplifyUnrelated
                      ? `trovan-route-line route-line-${route.id} is-simplified`
                      : isRouteMuted
                        ? `trovan-route-line route-line-${route.id} is-muted`
                        : `trovan-route-line route-line-${route.id}`
                }
                eventHandlers={{
                  click: () => selectRoute(route.id),
                }}
              />
            </>) : null}

            {route.vehicle?.currentLocation && markerOwner?.id === route.id && !routeIsHiddenForExceptions && displayMode !== 'density' ? (
              <FleetVehicleMarker vehicle={route.vehicle} fix={route.vehicle.currentLocation}
                color={multipleAssignments && !isRouteSelected ? '#455b68' : route.color}
                routeLabel={multipleAssignments ? `${assignments.length} route assignments` : `Route ${route.id}`}
                zoom={zoom} now={now} selected={isRouteSelected} muted={isRouteMuted}
                onSelect={multipleAssignments ? undefined : () => selectRoute(route.id)}>
                {multipleAssignments ? assignments.map(item =>
                  <div key={item.id}>Route {item.id} · {item.status.replace(/_/g, ' ')}</div>
                ) : <>
                  {route.driver && <div>Driver: {route.driver.firstName} {route.driver.lastName}</div>}
                  <Chip label={route.status.replace(/_/g, ' ')} size="small" color={getStatusColor(route.status) as never} sx={{ mt: 1 }} />
                </>}
              </FleetVehicleMarker>
            ) : null}

            {shouldClusterRoute && !routeIsHiddenForExceptions ? (
              <Marker
                title={`${routeLabel(route)} • ${stops.length} stops`}
                position={routeCentroid(route)}
                icon={createClusterIcon({
                  color: route.color,
                  count: stops.length,
                  label: routeLabel(route),
                  muted: !isRouteSelected,
                })}
                eventHandlers={{
                  click: () => selectRoute(route.id),
                }}
              >
                <Popup>
                  <Box sx={{ p: 0.5 }}>
                    <Typography variant="subtitle2" fontWeight={600}>
                      {routeLabel(route)}
                    </Typography>
                    <Typography variant="caption" display="block" color="text.secondary">
                      {stops.length} stops summarized
                    </Typography>
                  </Box>
                </Popup>
              </Marker>
            ) : null}

            {nearbyStopGroups.map((indices) => {
              const groupedStops = indices.map((index) => stops[index]);
              const anchor: [number, number] = [
                groupedStops.reduce((sum, stop) => sum + stop.lat, 0) / groupedStops.length,
                groupedStops.reduce((sum, stop) => sum + stop.lng, 0) / groupedStops.length,
              ];
              const project = (lat: number, lng: number) => L.CRS.EPSG3857.latLngToPoint(L.latLng(lat, lng), zoom);
              const anchorPoint = project(...anchor);
              const obstacles = routes.flatMap((otherRoute) => [
                ...(otherRoute.vehicle?.currentLocation
                  ? [project(otherRoute.vehicle.currentLocation.lat, otherRoute.vehicle.currentLocation.lng)]
                  : []),
                ...(otherRoute.stops || []).flatMap((stop, index) =>
                  otherRoute.id === route.id && indices.includes(index) ? [] : [project(stop.lat, stop.lng)]),
              ]);
              const offsets: Array<[number, number]> = [
                [0, 0], [0, -48], [48, 0], [-48, 0], [0, 48],
                [48, -48], [-48, -48], [48, 48], [-48, 48],
                [0, -80], [80, 0], [-80, 0], [0, 80],
              ];
              const offset = offsets.find(([x, y]) => obstacles.every((point) =>
                Math.abs(anchorPoint.x + x - point.x) >= 42 || Math.abs(anchorPoint.y + y - point.y) >= 42,
              )) || offsets.at(-1)!;
              const displayPoint = anchorPoint.add(L.point(...offset));
              const displayLatLng = L.CRS.EPSG3857.pointToLatLng(displayPoint, zoom);
              const position: [number, number] = [displayLatLng.lat, displayLatLng.lng];
              return (
                <Fragment key={`${route.id}-nearby-${indices.join('-')}`}>
                {offset[0] || offset[1] ? (
                  <Polyline positions={[anchor, position]} color={route.color} weight={1.5} opacity={0.75} dashArray="3 4" interactive={false} />
                ) : null}
                <Marker
                  key={`${route.id}-nearby-${indices.join('-')}`}
                  title={`${indices.length} nearby stops on ${routeLabel(route)}`}
                  position={position}
                  icon={createNearbyStopIcon(indices.length, route.color)}
                >
                  <Popup>
                    <Stack spacing={0.5}>
                      <Typography variant="subtitle2" fontWeight={600}>Nearby stops</Typography>
                      {indices.map((index) => (
                        <Button
                          key={index}
                          size="small"
                          sx={{ justifyContent: 'flex-start', textAlign: 'left' }}
                          onClick={event => {
                            // Closing the group detaches the click target. Do not let
                            // the same click reach Leaflet and close the new popup.
                            event.stopPropagation();
                            mapRef.current?.closePopup();
                            setSelectedStopKey(JSON.stringify([route.id, index]));
                            setInternalSelectedRoute(route.id);
                            onRouteSelect?.(route.id);
                            mapRef.current?.setView([stops[index].lat, stops[index].lng], 16, { animate: false });
                          }}
                        >
                          Stop #{index + 1} · {stops[index].address}
                        </Button>
                      ))}
                    </Stack>
                  </Popup>
                </Marker>
                </Fragment>
              );
            })}

            {visibleStops.filter((stop) => !groupedStopIndexes.has(stops.indexOf(stop))).map((stop) => {
              const originalIndex = Math.max(0, stops.indexOf(stop));
              const importance = stopImportance(stop);
              const stopRole =
                originalIndex === 0
                  ? 'start'
                  : originalIndex === stops.length - 1
                    ? 'end'
                    : 'stop';
              return (
              <Marker
                key={`${route.id}-stop-${originalIndex}`}
                ref={marker => {
                  const key = JSON.stringify([route.id, originalIndex]);
                  if (marker) stopMarkers.current.set(key, marker);
                  else stopMarkers.current.delete(key);
                }}
                zIndexOffset={isRouteSelected ? 1000 : 0}
                title={`${routeLabel(route)} stop ${originalIndex + 1}`}
                position={[stop.lat, stop.lng]}
                icon={createStopIcon({
                  place: size => placeStop(stop, size),
                  index: originalIndex,
                  color: route.color,
                  compact: stops.length >= 8 && !isDetail,
                  muted: isRouteMuted && importance === 'normal',
                  selected: isRouteSelected,
                  routeFocus,
                  importance,
                  role: stopRole,
                })}
                opacity={isRouteMuted ? 0.4 : 1}
                eventHandlers={{
                  click: () => selectRoute(route.id),
                }}
              >
                <Popup>
                  <Box sx={{ p: 0.5 }}>
                    <Typography variant="subtitle2" fontWeight={600}>
                      Stop #{originalIndex + 1}
                    </Typography>
                    <Typography variant="caption" display="block" color="text.secondary">
                      Type: {stop.type}
                    </Typography>
                    <Typography variant="caption" display="block" color="text.secondary">
                      {stop.address}
                    </Typography>
                  </Box>
                </Popup>
              </Marker>
              );
            })}
          </div>
          );
        })}

        <FitBounds routes={boundsRoutes} standaloneVehicles={standaloneVehicles} independentView={independentView} independentScopeKey={independentScopeKey} />
      </MapContainer>

      {routes.length === 0 && !standaloneVehicles.some(v => v.currentLocation) ? (
        <Box
          sx={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            textAlign: 'center',
            zIndex: 1000,
            px: 2.5,
            py: 1.8,
            borderRadius: 1.5,
            bgcolor: alpha(trovanColors.utility.panel, 0.86),
            border: `1px solid ${trovanColors.utility.borderStrong}`,
            backdropFilter: 'blur(18px)',
          }}
        >
          <Typography variant="h6" color="text.secondary">
            No routes to display
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Create routes to see them on the map
          </Typography>
        </Box>
      ) : null}
    </Box>
    </>
  );
}
