import { ArrowForward, Chat, HelpOutline, LocalShipping, Place } from '@mui/icons-material';
import { Box, Button, LinearProgress, Stack, Typography } from '@mui/material';
import { Link as RouterLink, useNavigate } from '../router';
import { isAuthBypassed, logout } from '../services/api.session';
import { StatusPill, type StatusPillTone } from '../components/StatusPill';
import { SurfacePanel } from '../components/SurfacePanel';
import LoadingState from '../components/ui/LoadingState';
import ErrorState from '../components/ui/ErrorState';
import { useDriverManifestQuery } from '../services/driverApi';
import { useCurrentOrganizationQuery } from '../services/organizationsApi';
import { useEffect, useState } from 'react';
import { driverRunTime, lastAssignmentCheck } from '../features/dispatch/utils/driverAssignmentTime';


const driverPrimaryButtonSx = {
  minHeight: 56,
  borderRadius: 1.5,
  fontSize: '1rem',
  '& .MuiButton-endIcon svg': {
    fontSize: 26,
  },
} as const;

function statusColor(status: string): StatusPillTone {
  const normalized = String(status || '').toLowerCase();
  if (['completed', 'serviced'].includes(normalized)) return 'success';
  if (['failed', 'cancelled'].includes(normalized)) return 'danger';
  if (['in_progress', 'assigned', 'arrived'].includes(normalized)) return 'info';
  if (['planned', 'pending'].includes(normalized)) return 'warning';
  return 'default';
}

export default function DriverWorkspacePage() {
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  const manifestQuery = useDriverManifestQuery();
  const [manualCheck, setManualCheck] = useState<number | null>(null);
  const refreshAssignments = async () => {
    setManualCheck(null);
    const result = await manifestQuery.refetch();
    if (result.isSuccess && result.fetchStatus === 'idle') setManualCheck(result.dataUpdatedAt);
  };
  const organizationQuery = useCurrentOrganizationQuery();
  const fleetTimezone = organizationQuery.data?.serviceTimezone;
  const manifest = manifestQuery.data ?? null;
  const routes = manifest?.routes || [];
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    // Only refresh local date labels. This must never poll GPS or fetch the manifest.
    let timer: number | undefined;
    const sync = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      setNow(new Date());
      timer = window.setTimeout(sync, 60_000 - Date.now() % 60_000);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await logout();
    } catch {
      navigate('/login?logout=incomplete', { replace: true });
    } finally {
      setSigningOut(false);
    }
  }

  if (signingOut) return <LoadingState label="Signing out…" minHeight="50vh" />;
  const signOut = !isAuthBypassed() && (
    <Button onClick={handleSignOut} sx={{ minHeight: 44, flexShrink: 0 }}>Sign out</Button>
  );
  if (manifestQuery.isLoading) {
    return <Stack alignItems="center"><LoadingState label="Loading driver workspace..." minHeight="50vh" />{signOut}</Stack>;
  }
  if (manifestQuery.isError || !manifest) {
    return (
      <Stack alignItems="center">
        <Box role="alert">
          <ErrorState title="Couldn’t load assigned routes"
            message="Your assignments could not be checked. Retry to load your route list."
            onRetry={() => { void manifestQuery.refetch(); }} />
        </Box>
        {signOut}
      </Stack>
    );
  }

  return (
    <Box
      sx={{
        minHeight: '100dvh',
        width: '100%',
        maxWidth: '100vw',
        px: { xs: 1.25, sm: 2 },
        pt: { xs: 'max(14px, env(safe-area-inset-top))', sm: 2 },
        pb: { xs: 'max(14px, env(safe-area-inset-bottom))', sm: 2 },
        bgcolor: 'background.default',
        position: 'relative',
        overflowX: 'hidden',
      }}
    >
      <Stack
        spacing={1.2}
        sx={{
          maxWidth: 460,
          mx: 'auto',
          position: 'relative',
          zIndex: 1,
          minWidth: 0,
        }}
      >
        <SurfacePanel
          variant="command"
          padding={1.5}
          sx={{
            borderTop: '2px solid', borderTopColor: 'primary.main',
            bgcolor: 'background.paper',
          }}
        >
          <Stack spacing={1.2}>
            <Stack direction="row" alignItems="center" spacing={1.1}>
              <Box
                sx={{
                  width: 42,
                  height: 42,
                  borderRadius: 1,
                  display: 'grid',
                  placeItems: 'center',
                  bgcolor: 'action.selected',
                  color: 'primary.main',
                  flex: '0 0 auto',
                }}
              >
                <LocalShipping />
              </Box>
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="subtitle2" sx={{ color: 'primary.main' }}>
                  TROVAN DRIVER
                </Typography>
                <Typography variant="h5" component="h1" sx={{ lineHeight: 1.1, overflowWrap: 'anywhere' }}>
                  {manifest
                    ? `${manifest.driver.firstName} ${manifest.driver.lastName}`
                    : 'Driver'}
                </Typography>
              </Box>
              {signOut}
            </Stack>
            <Typography variant="body2" color="text.secondary">
              {routes.length} assigned {routes.length === 1 ? 'route' : 'routes'}
            </Typography>
            <Stack direction="row" alignItems="center" flexWrap="wrap" gap={0.75}>
              <Typography variant="caption" color="text.secondary" role="status">
                {!manifestQuery.isFetching && manualCheck === manifestQuery.dataUpdatedAt && 'Assignments refreshed. '}
                {manifestQuery.isFetching ? 'Checking assignments…' : `Last checked ${lastAssignmentCheck(manifestQuery.dataUpdatedAt, fleetTimezone)}`}
              </Typography>
              <Button size="small" onClick={() => void refreshAssignments()} disabled={manifestQuery.isFetching}>
                Refresh assignments
              </Button>
            </Stack>
            <Button
              component={RouterLink}
              to="/driver/help"
              variant="outlined"
              startIcon={<HelpOutline />}
              fullWidth
              sx={{ borderColor: 'divider', color: 'text.primary' }}
            >
              Driver Quick Start & Help
            </Button>
          </Stack>
        </SurfacePanel>

        {routes.length === 0 ? (
          <SurfacePanel variant="command" padding={1.6}>
            <Typography variant="h5" sx={{ mb: 0.7 }}>
              No assigned routes
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Your route will appear here when it is assigned.
            </Typography>
          </SurfacePanel>
        ) : (
          <Stack spacing={1.2}>
            {routes.map((route) => {
              const progress = route.progress.totalStops
                ? (route.progress.completedStops / route.progress.totalStops) * 100
                : 0;
              return (
                <SurfacePanel key={route.routeRun.id} variant="command" padding={1.4}>
                  <Stack spacing={1.2}>
                    <Stack direction="row" spacing={1} justifyContent="space-between" alignItems="flex-start">
                      <Box sx={{ minWidth: 0 }}>
                        <Typography variant="subtitle2" color="text.secondary">
                          {driverRunTime(route.routeRun, fleetTimezone, now) ?? 'Planned start not confirmed'}
                        </Typography>
                        <Typography variant="h6" sx={{ overflowWrap: 'anywhere' }}>
                          {route.nextStop ? route.nextStop.presentation?.customerName || 'Next stop' : 'No remaining stops'}
                        </Typography>
                      </Box>
                      <StatusPill
                        label={route.routeRun.status.replace(/_/g, ' ')}
                        tone={statusColor(route.routeRun.status)}
                      />
                    </Stack>

                    <Box>
                      <Stack direction="row" justifyContent="space-between" sx={{ mb: 0.5 }}>
                        <Typography variant="caption" color="text.secondary">
                          {route.progress.completedStops}/{route.progress.totalStops} stops
                        </Typography>
                        <Typography variant="caption" color="text.secondary">
                          {route.progress.remainingStops} left
                        </Typography>
                      </Stack>
                      <LinearProgress
                        aria-label={`Route ${route.routeRun.id} stop completion`}
                        aria-valuetext={`${route.progress.completedStops} of ${route.progress.totalStops} stops completed`}
                        variant="determinate"
                        value={progress}
                        sx={{
                          height: 7,
                          borderRadius: 999,
                          bgcolor: 'action.hover',
                          '& .MuiLinearProgress-bar': {
                            bgcolor: 'primary.main',
                          },
                        }}
                      />
                    </Box>

                    <Stack spacing={0.75}>
                      {route.nextStop && <Stack direction="row" spacing={0.8} alignItems="flex-start">
                        <Place fontSize="small" sx={{ mt: 0.15, color: 'primary.main' }} />
                        <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                          {route.nextStop?.presentation?.address || 'Address pending'}
                        </Typography>
                      </Stack>}
                      <Stack direction="row" spacing={0.8} alignItems="center">
                        <Chat fontSize="small" sx={{ color: 'primary.main' }} />
                        <Typography variant="body2" color="text.secondary">
                          {route.messageSummary?.unreadCount || 0} unread messages
                        </Typography>
                      </Stack>
                      <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                        {route.vehicle
                          ? `${route.vehicle.make} ${route.vehicle.model} • ${route.vehicle.licensePlate}`
                          : 'Vehicle pending'}
                      </Typography>
                    </Stack>

                    <Button
                      component={RouterLink}
                      to={`/driver/route-runs/${route.routeRun.id}`}
                      variant="contained"
                      endIcon={<ArrowForward />}
                      size="large"
                      fullWidth
                      sx={driverPrimaryButtonSx}
                    >
                      {route.nextStop ? 'Start stop flow' : 'View route'}
                    </Button>
                  </Stack>
                </SurfacePanel>
              );
            })}
          </Stack>
        )}
      </Stack>
    </Box>
  );
}
