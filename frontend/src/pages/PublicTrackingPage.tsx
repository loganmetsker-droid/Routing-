import { AccessTime, LocalShipping, SupportAgent } from '@mui/icons-material';
import { Box, Button, Divider, Stack, Typography } from '@mui/material';
import { useEffect, useState } from 'react';
import { alpha } from '@mui/material/styles';
import { useParams } from '../router';
import { StatusPill, type StatusPillTone } from '../components/StatusPill';
import { SurfacePanel } from '../components/SurfacePanel';
import { TopoShellBackground } from '../components/TopoShellBackground';
import LoadingState from '../components/ui/LoadingState';
import { usePublicTrackingQuery } from '../services/publicTrackingApi';
import { trovanColors } from '../theme/designTokens';

function statusColor(status: string): StatusPillTone {
  const normalized = String(status || '').toLowerCase();
  if (['completed', 'serviced'].includes(normalized)) return 'success';
  if (['failed', 'cancelled'].includes(normalized)) return 'danger';
  if (['in_progress', 'assigned', 'arrived'].includes(normalized)) return 'info';
  if (['planned', 'pending', 'ready_for_dispatch'].includes(normalized)) return 'warning';
  return 'default';
}

export default function PublicTrackingPage() {
  const { token = '' } = useParams();
  const trackingQuery = usePublicTrackingQuery(token);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const data = trackingQuery.data;
  const tracking = !trackingQuery.isError && data && Date.parse(data.expiresAt) > now ? data : null;

  if (trackingQuery.isLoading) {
    return <LoadingState label="Loading tracking link..." minHeight="100vh" />;
  }

  if (!tracking) {
    return (
      <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', p: 3, bgcolor: trovanColors.black[950], position: 'relative', overflow: 'hidden' }}>
        <TopoShellBackground active tone="black" />
        <SurfacePanel
          variant="command"
          sx={{
            maxWidth: 720,
            width: '100%',
            position: 'relative',
            zIndex: 1,
            '& .MuiTypography-root': { color: '#FFF8ED' },
            '& .MuiTypography-body1': { color: alpha('#FFF8ED', 0.74) },
          }}
        >
          <Typography variant="h2" component="h1" sx={{ color: '#FFF8ED' }}>Tracking link unavailable</Typography>
          <Typography variant="body1" sx={{ mt: 1, color: alpha('#FFF8ED', 0.74) }}>
            This tracking link could not be loaded. It may have expired or the route run is no longer available.
          </Typography>
          <Button sx={{ mt: 2 }} variant="contained" disabled={trackingQuery.isFetching} onClick={() => void trackingQuery.refetch()}>
            Try again
          </Button>
        </SurfacePanel>
      </Box>
    );
  }

  const accent = tracking.organization.branding.accentColor || '#B97129';
  const brandName = tracking.organization.branding.brandName || tracking.organization.name;
  const summaryOnly = !tracking.locationSharing || tracking.locationSharing.state === 'summary';
  const latestTelemetry = !summaryOnly && tracking.locationSharing?.state === 'active'
    && now - trackingQuery.dataUpdatedAt < 20_000 ? tracking.latestTelemetry : null;
  const status = tracking.routeRun.status.toLowerCase();
  // The public summary belongs to a route, not a particular recipient's job.
  // After reassignment the link can contain a frozen, nonterminal status.
  const frozen = summaryOnly && status !== 'completed' && status !== 'cancelled';
  const headline = summaryOnly
    ? status === 'completed' ? 'Route completed' : status === 'cancelled' ? 'Route canceled' : 'Location sharing ended'
    : tracking.organization.branding.trackingHeadline || 'Delivery tracking';

  return (
    <Box
      sx={{
        minHeight: '100vh',
        bgcolor: trovanColors.black[950],
        backgroundImage: `radial-gradient(circle at top right, ${alpha(accent, 0.14)}, transparent 24%), linear-gradient(180deg, ${trovanColors.black[950]} 0%, ${trovanColors.black[900]} 100%)`,
        px: { xs: 1.5, md: 3 },
        py: { xs: 2, md: 4 },
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <TopoShellBackground active tone="black" />
      <Box sx={{ maxWidth: summaryOnly ? 760 : 1280, mx: 'auto', position: 'relative', zIndex: 1 }}>
        <Stack spacing={2.5}>
          <SurfacePanel
            variant="command"
            sx={{
              borderTop: `4px solid ${accent}`,
              background:
                `radial-gradient(circle at top left, ${alpha(accent, 0.16)}, transparent 24%), linear-gradient(180deg, ${alpha(trovanColors.utility.panel, 0.98)}, ${alpha(trovanColors.utility.panel, 0.94)})`,
              '& .MuiTypography-root': { color: '#FFF8ED' },
              '& .MuiTypography-subtitle2': { color: accent },
              '& .MuiTypography-body1': { color: alpha('#FFF8ED', 0.74) },
            }}
          >
            <Stack spacing={2}>
              <Typography variant="subtitle2" component="div" sx={{ color: accent }}>
                {brandName}
              </Typography>
              <Typography variant="h2" component="h1" sx={{ maxWidth: '14ch', color: '#FFF8ED' }}>
                {headline}
              </Typography>
              <Typography variant="body1" component="p" sx={{ maxWidth: 720, color: alpha('#FFF8ED', 0.74) }}>
                {summaryOnly ? 'Live location is no longer shared. This summary is available until the link expires.' :
                  'View the current route status. Location is shared only during the original active journey.'}
              </Typography>
              {!summaryOnly && <Stack direction="row" spacing={1} flexWrap="wrap">
                <StatusPill
                  label={tracking.routeRun.status.replace(/_/g, ' ')}
                  tone={statusColor(tracking.routeRun.status)}
                />
                <StatusPill label={`${tracking.stops.length} stops`} tone="default" />
              </Stack>}
            </Stack>
          </SurfacePanel>

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: summaryOnly ? 'minmax(0, 1fr)' : 'minmax(0, 1fr) minmax(0, 2fr)' }, gap: 2.5, overflowWrap: 'anywhere' }}>
            <Box sx={{ minWidth: 0 }}>
              <Stack spacing={2.5}>
                <SurfacePanel variant="subtle">
                  <Stack spacing={1.5}>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <AccessTime fontSize="small" />
                      <Typography variant="h4" component="h2">Route status</Typography>
                    </Stack>
                    {frozen && <Typography variant="body2">
                      Last reported route status: {status.replace(/_/g, ' ')}. This link no longer updates.
                    </Typography>}
                    {summaryOnly && !frozen && <Typography variant="body2">
                      {status === 'completed'
                        ? 'This does not confirm an individual delivery.'
                        : 'Contact the sender to check your delivery.'}
                    </Typography>}
                    {!summaryOnly && <Typography variant="body2" color="text.secondary">
                      Planned start: {tracking.routeRun.plannedStart || 'Pending'}
                    </Typography>}
                    {!summaryOnly && <Typography variant="body2" color="text.secondary">
                      Started: {tracking.routeRun.actualStart || 'Not yet'}
                    </Typography>}
                    {tracking.routeRun.completedAt && <Typography variant="body2" color="text.secondary">
                      Completed: {new Date(tracking.routeRun.completedAt).toLocaleString()}
                    </Typography>}
                    <Divider />
                    <Typography variant="body2" color="text.secondary">
                      Link expires: {new Date(tracking.expiresAt).toLocaleString()}
                    </Typography>
                  </Stack>
                </SurfacePanel>

                {!summaryOnly && <SurfacePanel variant="subtle">
                  <Stack spacing={1.5}>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <LocalShipping fontSize="small" />
                      <Typography variant="h4" component="h2">Vehicle</Typography>
                    </Stack>
                    <Typography variant="body2" color="text.secondary">
                      {tracking.vehicle
                        ? `${tracking.vehicle.make} ${tracking.vehicle.model}`
                        : 'Vehicle details pending'}
                    </Typography>
                    <Typography variant="body2" color="text.secondary">
                      {tracking.vehicle?.licensePlate || 'License plate pending'}
                    </Typography>
                    <Divider />
                    <Typography variant="subtitle2">Latest telemetry</Typography>
                    <Typography variant="body2" color="text.secondary">
                      {latestTelemetry
                        ? `${latestTelemetry.latitude.toFixed(3)}, ${latestTelemetry.longitude.toFixed(3)} at ${new Date(latestTelemetry.timestamp).toLocaleTimeString()}`
                        : 'Live location is not currently available.'}
                    </Typography>
                  </Stack>
                </SurfacePanel>}

                <SurfacePanel variant="subtle">
                  <Stack spacing={1.5}>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <SupportAgent fontSize="small" />
                      <Typography variant="h4" component="h2">Support</Typography>
                    </Stack>
                    <Typography variant="body2" color="text.secondary">
                      {tracking.organization.branding.supportEmail || 'Contact the sender of your tracking link for assistance.'}
                    </Typography>
                    <Typography variant="body2" color="text.secondary">
                      {tracking.organization.branding.supportPhone || ''}
                    </Typography>
                  </Stack>
                </SurfacePanel>
              </Stack>
            </Box>

            {!summaryOnly && <Box sx={{ minWidth: 0 }}>
              <SurfacePanel variant="command">
                <Stack spacing={1.5}>
                  <Typography variant="h3" component="h2">Stop progress</Typography>
                  <Typography variant="body2" color="text.secondary">
                    Confirmed progress for this journey.
                  </Typography>
                  <Stack spacing={1.25}>
                    {tracking.stops.map((stop) => (
                      <SurfacePanel
                        key={stop.id}
                        variant="muted"
                        sx={{
                          borderColor: alpha(accent, 0.16),
                        }}
                      >
                        <Stack
                          direction={{ xs: 'column', md: 'row' }}
                          justifyContent="space-between"
                          spacing={1}
                        >
                          <Box>
                            <Typography variant="subtitle1" sx={{ mb: 0.35 }}>
                              Stop {stop.stopSequence}
                            </Typography>
                            <Typography variant="body2" color="text.secondary">
                              Planned arrival: {stop.plannedArrival || 'Pending'}
                            </Typography>
                            {stop.actualArrival ? (
                              <Typography variant="body2" color="text.secondary">
                                Arrived: {stop.actualArrival}
                              </Typography>
                            ) : null}
                          </Box>
                          <StatusPill label={stop.status.replace(/_/g, ' ')} tone={statusColor(stop.status)} />
                        </Stack>
                      </SurfacePanel>
                    ))}
                  </Stack>
                </Stack>
              </SurfacePanel>
            </Box>}
          </Box>
        </Stack>
      </Box>
    </Box>
  );
}
