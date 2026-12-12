import { Box, Typography } from '@mui/material';
import {
  MapContainer,
  Marker,
  Polyline,
  Popup,
} from 'react-leaflet';
import PageSection from '../../../components/ui/PageSection';
import EmptyState from '../../../components/ui/EmptyState';
import type { DispatchRoute } from '../../../types/dispatch';
import { routeLine } from '../utils/routeMap';
import { operationalRouteColors } from '../../../components/maps/fleetIdentity';
import { MapFilmOverlay, trovanMapLayer } from '../../../components/maps/mapPresentation';
import { FleetBasemap } from '../../../components/maps/FleetBasemap';
import 'leaflet/dist/leaflet.css';

type DispatchMapProps = {
  route: DispatchRoute | null;
};

export default function DispatchMap({ route }: DispatchMapProps) {
  const { points: polyline, kind } = routeLine(route);

  if (!route) {
    return (
      <PageSection title="Map" subtitle="Supporting context for the selected route">
        <EmptyState
          title="No route selected"
          message="Select a route to inspect trusted stop geometry."
        />
      </PageSection>
    );
  }

  if (polyline.length < 2) {
    return (
      <PageSection title="Map" subtitle="Supporting context for the selected route">
        <EmptyState
          title="Route geometry unavailable"
          message="This route has no trustworthy coordinate sequence yet."
        />
      </PageSection>
    );
  }

  return (
    <PageSection title="Map" subtitle={kind === 'sequence' ? 'Dashed lines show stop order, not a driven path.' : 'Recorded route geometry'}>
      <Box sx={{ height: 320, overflow: 'hidden', borderRadius: 2, position: 'relative', '& .leaflet-tile-pane': { filter: trovanMapLayer.tileFilter } }} className="trovan-map">
        <MapContainer
          attributionControl
          center={polyline[0]}
          zoom={11}
          style={{ height: '100%', width: '100%' }}
          scrollWheelZoom
        >
          <FleetBasemap />
          <Polyline positions={polyline} interactive={false} pathOptions={{ color: '#fff', weight: 7, dashArray: kind === 'sequence' ? '5 7' : undefined }} />
          <Polyline positions={polyline} pathOptions={{ color: operationalRouteColors([route]).get(route.id), weight: 4, dashArray: kind === 'sequence' ? '5 7' : undefined }} />
          {kind === 'sequence' && polyline.map((point, index) => (
            <Marker key={`${route.id}-${index}`} position={point}>
              <Popup>
                <Typography variant="body2">Stop {index + 1}</Typography>
              </Popup>
            </Marker>
          ))}
        </MapContainer>
        <MapFilmOverlay />
      </Box>
    </PageSection>
  );
}
