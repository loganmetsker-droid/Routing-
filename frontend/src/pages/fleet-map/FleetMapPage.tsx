import { useEffect, useState } from 'react';
import { Alert, Box, Button, Checkbox, FormControlLabel, Stack, Typography } from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import MultiRouteMap from '../../components/maps/MultiRouteMap';
import LoadingState from '../../components/ui/LoadingState';
import { buildDispatchMapRoutes } from '../../features/dispatch/utils/opsMapData';
import { getSession } from '../../services/api.session';
import { trovanBrandAssets } from '../../theme/designTokens';
import { ApiError, isAccessDeniedError } from '../../services/apiClient';
import { getRoutes } from '../../services/dispatchApi';
import { getJobs } from '../../services/jobsApi';
import { getDrivers, getVehicles } from '../../services/fleetApi';
import { getTrackingLocations } from '../../services/trackingApi';
import { getTrovanDataMode, usesPreviewDataMode } from '../../services/dataMode';
import { canViewFleetMap, monitorChannel } from './monitorSession';
import FleetMapLink from './FleetMapLink';
import { fleetMapSnapshot } from './fleetMapSnapshot';

async function readMonitor() {
  const { user } = await getSession();
  if (!canViewFleetMap(user)) throw new ApiError('Fleet access denied', 403);
  const [routes, jobs, drivers, vehicles, tracking] = await Promise.all([
    getRoutes(), getJobs(), getDrivers(), getVehicles(), getTrackingLocations(),
  ]);
  const view = fleetMapSnapshot(buildDispatchMapRoutes({ routes, jobs, drivers, vehicles }), tracking.vehicles);
  return { ...view, channelName: monitorChannel(user) };
}

export default function FleetMapPage() {
  const [scope, setScope] = useState('');
  const [fitRequest, setFitRequest] = useState(0);
  const [follow, setFollow] = useState(false);
  const query = useQuery({
    queryKey: ['private-fleet-map'], queryFn: readMonitor, retry: false, gcTime: 0,
    refetchInterval: 30_000, refetchOnWindowFocus: 'always', refetchOnMount: 'always',
  });
  const data = query.isError ? undefined : query.data;
  const routeScope = (id: string) => 'route:' + id;
  const vehicleScope = (id: string) => 'vehicle:' + id;
  useEffect(() => {
    if (!follow || !data?.channelName) return;
    const channel = new BroadcastChannel(data.channelName);
    channel.onmessage = event => {
      // Messages only suggest focus; the current authenticated snapshot remains authoritative.
      if (event.data?.type === 'dispatch-route' &&
          data.allRoutes.some(route => route.id === event.data.routeId)) setScope(routeScope(event.data.routeId));
    };
    channel.postMessage({ type: 'request-focus' });
    return () => channel.close();
  }, [follow, data]);
  useEffect(() => {
    const old = document.title;
    document.title = 'Fleet map · Trovan';
    return () => { document.title = old; };
  }, []);

  if (query.isPending) return <LoadingState label="Checking fleet map access…" minHeight="90vh" />;
  if (!data) return (
    <Stack component="main" spacing={2} sx={{ p: 3, maxWidth: 650 }}>
      <Alert severity="error">{isAccessDeniedError(query.error)
        ? 'Fleet map access unavailable. Your current session does not have access to this fleet.'
        : 'Fleet map unavailable. Trovan could not verify your session or refresh the fleet data.'}</Alert>
      <Button disabled={query.isFetching} onClick={() => void query.refetch()}>Retry fleet map</Button>
    </Stack>
  );
  const routes = scope ? data.allRoutes.filter(route => routeScope(route.id) === scope) : data.allRoutes;
  const standalone = scope ? data.standalone.filter(vehicle => vehicleScope(vehicle.id) === scope) : data.standalone;
  const hasGeometry = standalone.length > 0 || routes.some(route =>
    route.vehicle?.currentLocation || route.stops?.length || route.polyline?.coordinates?.length);
  return (
    <Box component="main" sx={{ display: 'flex', flexDirection: 'column', minHeight: '100dvh', bgcolor: 'background.paper', color: 'text.primary' }}>
      <Stack component="header" direction="row" flexWrap="wrap" useFlexGap gap={1.25} alignItems="center"
        justifyContent="space-between" sx={{ p: { xs: 1.5, md: 2 }, borderBottom: 1, borderColor: 'divider' }}>
        <Stack direction="row" spacing={1.5} alignItems="center">
          <Box component="img" src={trovanBrandAssets.halfScript} alt="Trovan" sx={theme => ({
            width: { xs: 72, md: 94 }, height: 30, objectFit: 'contain',
            filter: theme.palette.mode === 'light' ? 'brightness(0.18)' : 'none',
          })} />
          <Box sx={{ pl: 1.5, borderLeft: 1, borderColor: 'divider' }}><Typography component="h1" variant="h5">Fleet map</Typography>
          <Typography variant="body2" color="text.secondary">{usesPreviewDataMode(getTrovanDataMode()) ? 'Preview fleet · ' : ''}
            {data.reportCount} reporting {data.reportCount === 1 ? 'vehicle' : 'vehicles'} · Checked {new Date(query.dataUpdatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</Typography>
          </Box>
        </Stack>
        <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap" useFlexGap>
          <Box component="select" aria-label="Map scope" value={scope} onChange={event => { setFollow(false); setScope(event.target.value); }}
            sx={{ font: 'inherit', maxWidth: '100%', minHeight: 40, border: 1, borderRadius: 1, borderColor: 'divider', p: 0.75, bgcolor: 'background.paper', color: 'text.primary' }}>
            <option value="">Whole fleet</option>
            {data.allRoutes.map(route => <option key={route.id} value={routeScope(route.id)}>{route.id} {route.vehicle ? '· ' + route.vehicle.licensePlate : ''}</option>)}
            {data.standalone.map(vehicle => <option key={vehicle.id} value={vehicleScope(vehicle.id)}>{vehicle.licensePlate}</option>)}
            {scope && !routes.length && !standalone.length ? <option value={scope}>Selection no longer available</option> : null}
          </Box>
          <FormControlLabel disabled={!data.channelName} control={<Checkbox size="small" checked={follow} onChange={event => setFollow(event.target.checked)} />} label="Follow Dispatch selection" />
          <Button size="small" disabled={query.isFetching} onClick={() => void query.refetch()}>Refresh fleet map</Button>
          <FleetMapLink />
        </Stack>
      </Stack>
      {hasGeometry ? <Box sx={{ flex: 1, minHeight: 300, position: 'relative', '& > .trovan-map': { position: 'absolute', inset: 0 } }}>
        <MultiRouteMap independentView independentScopeKey={JSON.stringify([scope, fitRequest])} routes={routes} standaloneVehicles={standalone} height="100%" showLegend={false} />
        <Button size="small" variant="outlined" onClick={() => setFitRequest(value => value + 1)}
          sx={{ position: 'absolute', bottom: 28, right: 12, zIndex: 500, bgcolor: 'background.paper', '&:hover': { bgcolor: 'background.paper' } }}>
          Fit {scope ? 'selection' : 'whole fleet'}
        </Button>
      </Box> : <Alert severity="info" sx={{ m: 2 }}>No reported locations or mapped stops in this view. Choose another route or wait for a vehicle report.</Alert>}
    </Box>
  );
}
