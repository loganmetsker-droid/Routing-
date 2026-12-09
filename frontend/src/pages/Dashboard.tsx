import { lazy, Suspense, useMemo, useState } from 'react';
import { Alert, Box, Button } from '@mui/material';
import { useNavigate } from '../router';
import { useDispatchBoardQuery } from '../features/dispatch/api/routeRunsApi';
import { useRoutesQuery } from '../services/dispatchApi';
import { useDriversQuery, useVehiclesQuery } from '../services/fleetApi';
import LiveRouteMapPanel from '../components/maps/LiveRouteMapPanel';
import TodayDashboard from '../components/operations-v2/TodayDashboard';
import LoadingState from '../components/ui/LoadingState';
import { buildTodayDashboard } from './todayDashboardModel';

const DashboardReports = lazy(() => import('./DashboardReports'));

export default function Dashboard() {
  const navigate = useNavigate();
  const board = useDispatchBoardQuery(30_000);
  const routes = useRoutesQuery();
  const drivers = useDriversQuery();
  const vehicles = useVehiclesQuery();
  const [showReports, setShowReports] = useState(false);
  const model = useMemo(() => buildTodayDashboard({ routes: board.data?.routeRuns ?? [], stops: board.data?.routeRunStops ?? [], exceptions: board.data?.exceptions ?? [], drivers: drivers.data ?? [] }), [board.data, drivers.data]);
  if (board.isLoading) return <LoadingState label="Loading today’s operations…" minHeight="50vh" />;
  if (board.isError && !board.data) return <Alert severity="error" action={<Button color="inherit" onClick={() => void board.refetch()}>Retry</Button>}>The dispatch board could not be loaded. Retry to see current operations.</Alert>;
  return <>
    {board.isError && <Alert severity="warning" sx={{ mb: 2 }} action={<Button color="inherit" onClick={() => void board.refetch()}>Retry</Button>}>Updates are unavailable. Showing the last loaded board; route status may be out of date.</Alert>}
    {(drivers.isError || vehicles.isError || routes.isError) && <Alert severity="warning" sx={{ mb: 2 }}>Some driver, vehicle, or map details could not be loaded. Route counts still reflect the dispatch board.</Alert>}
    <TodayDashboard model={model} onNavigate={navigate} updatedAt={board.dataUpdatedAt} refreshing={board.isFetching} map={<LiveRouteMapPanel defaultMapStyle="clean" routes={routes.data ?? []} routeRuns={board.data?.routeRuns ?? []} routeRunStops={board.data?.routeRunStops ?? []} vehicles={vehicles.data ?? []} drivers={drivers.data ?? []} height={390} emptyTitle="Your routes will appear here" emptyBody="Routes with geocoded stops or route geometry appear on the map." />} />
    <Box sx={{ mt: 3, borderTop: '1px solid', borderColor: 'divider', pt: 1.5 }}>
      <Button onClick={() => setShowReports((value) => !value)} aria-expanded={showReports} aria-controls="today-operational-reports">{showReports ? 'Hide' : 'Show'} operational reports & setup</Button>
      {showReports && <Box id="today-operational-reports" sx={{ mt: 2 }}><Suspense fallback={<LoadingState label="Loading reports…" />}><DashboardReports /></Suspense></Box>}
    </Box>
  </>;
}
