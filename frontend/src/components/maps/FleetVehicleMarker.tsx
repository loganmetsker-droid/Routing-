import { useMemo, useState, type ReactNode } from 'react';
import { Button } from '@mui/material';
import L from 'leaflet';
import { Marker, Popup, Circle, Tooltip, useMap } from 'react-leaflet';
import { describeFix, truckBadgeSize, type FleetMapVehicle, type VehicleFix } from './fleetIdentity';

export function FleetVehicleMarker({ vehicle, fix, color, routeLabel, zoom, now, selected, muted, onSelect, children }: {
  vehicle: FleetMapVehicle; fix: VehicleFix; color: string; routeLabel?: string;
  zoom: number; now: number; selected?: boolean; muted?: boolean; onSelect?: () => void; children?: ReactNode;
}) {
  const map = useMap();
  const [inspecting, setInspecting] = useState(false);
  const { freshness, label } = describeFix(fix, now);
  const detailed = zoom >= 16;
  const icon = useMemo(() => {
    const { size, anchor } = truckBadgeSize(detailed ? 16 : 10);
    const tone = /^#[a-fA-F0-9]{6}$/.test(color) ? color : '#455b68';
    // SVG's actual tip is the bottom center (no padding). Never displace a
    // reported coordinate to deconflict it from a planned stop.
    const outline = freshness === 'live' ? '' : 'stroke-dasharray="3 2"';
    return L.divIcon({ className: 'custom-vehicle-marker', iconSize: size, iconAnchor: anchor,
      popupAnchor: [0, -size[1]], tooltipAnchor: [0, -Math.round(size[1] / 2)],
      html: `<svg aria-hidden="true" width="${size[0]}" height="${size[1]}" viewBox="0 0 44 44" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M8 1h28q7 0 7 7v18q0 6-7 6h-7l-7 12-7-12H8q-7 0-7-6V8q0-7 7-7Z" fill="#fff"/>
        <path d="M8 3h28q5 0 5 5v17q0 5-5 5h-8l-6 10-6-10H8q-5 0-5-5V8q0-5 5-5Z" fill="${tone}" stroke="${tone}" stroke-width="1"/>
        <rect x="4.5" y="4.5" rx="4" width="35" height="24" fill="none" stroke="#fff" stroke-opacity="${freshness === 'live' ? '0' : '.9'}" ${outline}/>
        <g stroke="white" stroke-width="1.8" stroke-linejoin="round" fill="none"><path d="M8 10h16v12H8zM24 14h6l5 5v3H24"/>
        ${detailed ? '<path d="M27 15.5h2.5l3 3H27zM11 13h10M11 16h10"/>' : ''}
        <circle cx="14" cy="23" r="2.5" fill="${tone}"/><circle cx="30" cy="23" r="2.5" fill="${tone}"/></g></svg>` });
  }, [color, detailed, freshness]);
  const position: [number, number] = [fix.lat, fix.lng];
  const name = vehicle.licensePlate || vehicle.id;
  const title = `${name} · ${routeLabel || 'No route shown'} · ${label}`;
  return <>
    {inspecting && detailed && fix.accuracyMeters !== undefined && fix.accuracyMeters > 0 &&
      <Circle center={position} radius={fix.accuracyMeters} pathOptions={{ color, fillOpacity: 0.07, weight: 1, dashArray: '4 4', interactive: false }} />}
    <Marker title={title} alt={title} position={position} icon={icon}
      zIndexOffset={selected ? 1400 : 1050} opacity={muted ? 0.58 : 1}
      eventHandlers={{ click: onSelect, popupopen: () => setInspecting(true), popupclose: () => setInspecting(false) }}>
      <Tooltip key={detailed ? 'detail' : 'overview'} direction="right" offset={[detailed ? 23 : 16, 0]} permanent={detailed}>
        {name}{detailed && freshness !== 'live' ? ' · last known' : ''}
      </Tooltip>
      <Popup><div style={{ minWidth: 160 }}>
        <strong>{name}</strong><div>{vehicle.make} {vehicle.model}</div>
        <div>{routeLabel || 'No route shown'}</div>
        <div>{label}</div>
        <div>{fix.timestamp ? <>Reported <time dateTime={fix.timestamp}>{new Date(fix.timestamp).toLocaleString()}</time></> : 'Report time unavailable'}</div>
        <div>{fix.accuracyMeters === undefined ? 'GPS accuracy not reported' : `Reported accuracy: ${fix.accuracyMeters} m`}</div>
        {children}
        {!detailed && <Button size="small" onClick={() => map.setView(position, 17)}>Inspect street detail</Button>}
      </div></Popup>
    </Marker>
  </>;
}
