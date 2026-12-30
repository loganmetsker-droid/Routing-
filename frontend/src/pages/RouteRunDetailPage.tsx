import { useVisibleReceipts } from '../features/dispatch/useVisibleReceipts';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Add, ChevronLeft, ExpandMore } from '@mui/icons-material';
import { useCurrentOrganizationQuery } from '../services/organizationsApi';
import { useVehiclesQuery } from '../services/fleetApi';
import { getSession } from '../services/api.session';
import { operationalRouteColors } from '../components/maps/fleetIdentity';
import { resolvePodTimezone } from './podPresentation';
import {
  closureBlocker, isRouteClosed, isStopClosed, readableStatus, routeClock, routeHeading, startBlocker, stopProof,
} from '../features/dispatch/utils/routeStopPresentation';
import { Link as RouterLink, useParams } from '../router';
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  List,
  ListItem,
  ListItemText,
  Menu,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { PageHeader } from '../components/PageHeader';
import { StatusPill } from '../components/StatusPill';
import { SurfacePanel } from '../components/SurfacePanel';
import RouteStopStatusSummary from '../components/dispatch/RouteStopStatusSummary';
import LoadingState from '../components/ui/LoadingState';
import { ApiError } from '../services/apiClient';
import {
  useCreateExceptionMutation,
  NotificationDeliveryRecord,
  RouteRunStopRecord,
  type RouteRunMessageRecord,
  type ProofArtifactRecord,
  type StopEventRecord,
  useCreateRouteRunMessageMutation,
  useRouteRunShareLinkMutation,
  useRouteRunMessagesQuery,
  getRouteRunsErrorMessage,
  fetchProofArtifactBlob,
  useCompleteRouteRunMutation,
  useRouteRunDetailQuery,
  useRouteRunStopMutation,
  useStartRouteRunMutation,
} from '../features/dispatch/api/routeRunsApi';
import { parseSignatureStrokes } from '../features/dispatch/signatureProof';

function statusColor(status: string): 'default' | 'success' | 'warning' | 'error' | 'info' {
  const normalized = String(status || '').toLowerCase();
  if (['completed', 'serviced', 'resolved'].includes(normalized)) return 'success';
  if (['failed', 'cancelled'].includes(normalized)) return 'error';
  if (['in_progress', 'arrived', 'assigned', 'ready_for_dispatch'].includes(normalized)) return 'info';
  if (['open', 'rescheduled'].includes(normalized)) return 'warning';
  return 'default';
}

type FormatWhen = ReturnType<typeof routeClock>['when'];

function deliverySummary(delivery: NotificationDeliveryRecord, formatWhen: FormatWhen) {
  const parts = [
    delivery.channel,
    delivery.recipient,
    delivery.provider,
    formatWhen(delivery.sentAt || delivery.createdAt),
  ];
  return parts.filter(Boolean).join(' • ');
}

function signatureSummary(proof: ProofArtifactRecord, formatWhen: FormatWhen) {
  const metadata = proof.metadata || {};
  const signerName = typeof metadata.signerName === 'string' ? metadata.signerName : 'Signer pending';
  const capturedAt = typeof metadata.capturedAt === 'string' ? metadata.capturedAt : proof.createdAt;
  return `${signerName} • ${formatWhen(capturedAt)}`;
}

type CompletionLocationEvidence = {
  status: 'within_range' | 'attention' | 'unavailable';
  thresholdMeters: number;
  varianceMeters: number | null;
  telemetryAt: string | null;
  reason: string | null;
};

function parseCompletionLocationEvidence(
  events: StopEventRecord[],
): CompletionLocationEvidence | null {
  const servicedEvents = events
    .filter((event) => String(event.eventType).toUpperCase() === 'SERVICED')
    .sort((left, right) =>
      String(right.happenedAt || '').localeCompare(String(left.happenedAt || '')),
    );
  for (const event of servicedEvents) {
    const value = event.payload?.completionLocationEvidence;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const status = record.status;
    if (
      status !== 'within_range' &&
      status !== 'attention' &&
      status !== 'unavailable'
    ) {
      continue;
    }
    return {
      status,
      thresholdMeters: Number(record.thresholdMeters || 250),
      varianceMeters:
        typeof record.varianceMeters === 'number' ? record.varianceMeters : null,
      telemetryAt:
        typeof record.telemetryAt === 'string' ? record.telemetryAt : null,
      reason: typeof record.reason === 'string' ? record.reason : null,
    };
  }
  return null;
}

function CompletionLocationEvidencePanel({
  evidence,
  stopIndex,
  formatWhen,
}: {
  formatWhen: FormatWhen;
  evidence: CompletionLocationEvidence;
  stopIndex: number;
}) {
  const isAttention = evidence.status === 'attention';
  const isVerified = evidence.status === 'within_range';
  const title = isAttention
    ? 'Review completion location'
    : isVerified
      ? 'Completion location verified'
      : 'Completion location not verified';
  const distance =
    evidence.varianceMeters === null
      ? evidence.reason || 'No trustworthy vehicle position was available at completion.'
      : `${evidence.varianceMeters.toLocaleString()} m from the planned stop • ${evidence.thresholdMeters.toLocaleString()} m review threshold`;

  return (
    <Alert
      severity={isAttention ? 'warning' : isVerified ? 'success' : 'info'}
      data-testid={`route-run-stop-location-evidence-${stopIndex}`}
    >
      <Typography variant="subtitle2">{title}</Typography>
      <Typography variant="body2">{distance}</Typography>
      <Typography variant="caption" color="text.secondary">
        Latest vehicle telemetry{evidence.telemetryAt ? ` at ${formatWhen(evidence.telemetryAt)}` : ''};
        not driver-device GPS.
      </Typography>
    </Alert>
  );
}

function SignatureProofPreview({ proof }: { proof: ProofArtifactRecord }) {
  const strokes = parseSignatureStrokes(proof.metadata?.strokes);

  if (!strokes) {
    return (
      <Typography variant="caption" color="text.secondary">
        Signature strokes unavailable or invalid.
      </Typography>
    );
  }

  return (
    <Box
      component="svg"
      viewBox="0 0 600 220"
      preserveAspectRatio="xMidYMid meet"
      sx={{
        width: '100%',
        height: 96,
        mt: 0.75,
        borderRadius: 1,
        border: '1px solid',
        borderColor: 'divider',
        bgcolor: 'rgba(255,255,255,0.04)',
      }}
    >
      {strokes.map((stroke, index) => {
        const points = stroke
          .map((point) => `${point.x * 600},${point.y * 220}`)
          .join(' ');
        return (
          <polyline
            key={`${proof.id}-${index}`}
            points={points}
            fill="none"
            stroke="currentColor"
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
      })}
    </Box>
  );
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('readonly', 'true');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    const copied = document.execCommand('copy');
    input.remove();
    if (!copied) {
      throw new Error('Clipboard access is unavailable.');
    }
  }
}

export default function RouteRunDetailPage() {
  const { id = '' } = useParams();
  const [error, setError] = useState<string | null>(null);
  const [actionStop, setActionStop] = useState<RouteRunStopRecord | null>(null);
  const [actionType, setActionType] = useState<'note' | 'proof' | 'fail' | 'reschedule' | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [exceptionDialogOpen, setExceptionDialogOpen] = useState(false);
  const [exceptionCode, setExceptionCode] = useState('');
  const [exceptionMessage, setExceptionMessage] = useState('');
  const [exceptionStopId, setExceptionStopId] = useState('');
  const [routeMessageDraft, setRouteMessageDraft] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileType, setFileType] = useState<'DOCUMENT' | 'BOL'>('DOCUMENT');
  const [menu, setMenu] = useState<{ anchor: HTMLElement; stopId: string } | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const routeRunDetailQuery = useRouteRunDetailQuery(id);
  const organization = useCurrentOrganizationQuery();
  const vehicles = useVehiclesQuery();
  const session = useQuery({ queryKey: ['route-detail-session'], queryFn: getSession, retry: false });
  const user = session.data?.user;
  const canDispatch = session.isSuccess && (user?.roles?.length ? user.roles : [user?.role])
    .some(role => ['OWNER', 'ADMIN', 'DISPATCHER'].includes(String(role).toUpperCase()));
  const { timeZone, fallback } = resolvePodTimezone(organization.data?.serviceTimezone);
  const { day, when: formatWhen } = useMemo(() => routeClock(timeZone), [timeZone]);
  const routeMessagesQuery = useRouteRunMessagesQuery(id);
  const startRouteMutation = useStartRouteRunMutation();
  const completeRouteMutation = useCompleteRouteRunMutation();
  const stopMutation = useRouteRunStopMutation();
  const shareLinkMutation = useRouteRunShareLinkMutation();
  const createExceptionMutation = useCreateExceptionMutation();
  const createMessageMutation = useCreateRouteRunMessageMutation();
  const detail = routeRunDetailQuery.data ?? null;
  const loading = routeRunDetailQuery.isLoading;
  const routeId = !routeRunDetailQuery.isError && detail?.routeRun.id;
  useLayoutEffect(() => {
    if (!routeId || !headingRef.current) return;
    const heading = headingRef.current;
    heading.focus({ preventScroll: true });
    // The app shell scrolls inside main. Keep its preview notice in view, too.
    for (let node = heading.parentElement; node; node = node.parentElement) {
      if (node.scrollTop) node.scrollTop = 0;
      if (node.id === 'main-content') break;
    }
  }, [routeId]);
  const busy = stopMutation.isPending || startRouteMutation.isPending || completeRouteMutation.isPending;
  const selectedStop = detail?.stops.find(stop => stop.id === actionStop?.id);
  const editable = canDispatch && detail && !isRouteClosed(detail.routeRun.status);
  const canSave = Boolean(editable && selectedStop && (actionType === 'note' || actionType === 'proof'
    || (detail?.routeRun.status === 'in_progress' && !isStopClosed(selectedStop.status))));
  const openAction = (stop: RouteRunStopRecord, action: NonNullable<typeof actionType>) => {
    setMenu(null);
    setError(null);
    setActionType(action);
    setActionStop(stop);
    setInputValue('');
    setFile(null);
    setFileType('DOCUMENT');
  };
  const dismissAction = () => {
    setActionStop(null);
    setActionType(null);
    setFile(null);
    setInputValue('');
    setError(null);
  };
  const routeMessages: RouteRunMessageRecord[] =
    routeMessagesQuery.data?.messages || detail?.messages || [];
  const receiptList = useVisibleReceipts<HTMLUListElement>(id, routeMessages, 'DISPATCH');

  const eventsByStop = useMemo(() => {
    const events = detail?.stopEvents || [];
    return events.reduce<Record<string, StopEventRecord[]>>((acc, event) => {
      acc[event.routeRunStopId] = [...(acc[event.routeRunStopId] || []), event];
      return acc;
    }, {});
  }, [detail]);

  const completionEvidenceByStop = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(eventsByStop)
          .map(([stopId, events]) => [stopId, parseCompletionLocationEvidence(events)] as const)
          .filter(
            (entry): entry is readonly [string, CompletionLocationEvidence] =>
              entry[1] !== null,
          ),
      ),
    [eventsByStop],
  );

  const proofsByStop = useMemo(() => {
    const proofs = detail?.proofArtifacts || [];
    return proofs.reduce<Record<string, ProofArtifactRecord[]>>((acc, proof) => {
      acc[proof.routeRunStopId] = [...(acc[proof.routeRunStopId] || []), proof];
      return acc;
    }, {});
  }, [detail]);

  const runStopAction = async (stopId: string, action: 'arrived' | 'serviced') => {
    const stop = detail?.stops.find(item => item.id === stopId);
    if (!canDispatch || busy || !stop || detail?.routeRun.status !== 'in_progress' || isStopClosed(stop.status)) return;
    if (action === 'arrived' ? stop.status === 'ARRIVED' : stop.status !== 'ARRIVED' || !stopProof(stop).ready) return;
    setError(null);
    try {
      await stopMutation.mutateAsync({
        routeRunId: id,
        stopId,
        kind: action,
      });
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const submitModalAction = async () => {
    if (!actionStop || !actionType || busy || !canSave || (actionType === 'proof' && !file)) return;
    setError(null);
    try {
      await stopMutation.mutateAsync({
        routeRunId: id,
        stopId: actionStop.id,
        kind: actionType === 'proof' ? 'proofFile' : actionType,
        proofFile: file ? { file, type: fileType } : undefined,
        value: inputValue.trim(),
      });
      dismissAction();
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const handleStartRoute = async () => {
    if (!canDispatch || !detail || busy || startBlocker(detail)) return;
    setError(null);
    try {
      await startRouteMutation.mutateAsync(id);
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const handleCompleteRoute = async () => {
    if (!canDispatch || !detail || busy || detail.routeRun.status !== 'in_progress' || closureBlocker(detail)) return;
    setError(null);
    try {
      await completeRouteMutation.mutateAsync(id);
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const handleCopyTrackingLink = async () => {
    setError(null);
    try {
      const link = await shareLinkMutation.mutateAsync(id);
      await copyText(link.url);
      setError(`Tracking link copied: ${link.url}`);
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const handleCreateException = async () => {
    setError(null);
    try {
      await createExceptionMutation.mutateAsync({
        routeId: id,
        routeRunStopId: exceptionStopId || undefined,
        code: exceptionCode.trim().toUpperCase(),
        message: exceptionMessage.trim(),
        details: { source: 'route-run-detail' },
      });
      setExceptionDialogOpen(false);
      setExceptionCode('');
      setExceptionMessage('');
      setExceptionStopId('');
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const handleSendRouteMessage = async () => {
    if (!routeMessageDraft.trim()) return;
    setError(null);
    try {
      await createMessageMutation.mutateAsync({
        routeRunId: id,
        payload: {
          body: routeMessageDraft.trim(),
          routeRunStopId: null,
        },
      });
      setRouteMessageDraft('');
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const openProofFile = async (proof: ProofArtifactRecord) => {
    setError(null);
    try {
      const { blob, filename } = await fetchProofArtifactBlob(proof.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  if (loading) {
    return <LoadingState label="Loading route run detail..." minHeight="50vh" />;
  }

  if (routeRunDetailQuery.isError || !detail?.routeRun) {
    const status = routeRunDetailQuery.error instanceof ApiError
      ? routeRunDetailQuery.error.status : undefined;
    const title = status === 401 ? 'Sign in to view this route'
      : status === 403 ? 'Route access denied'
      : status === 404 || !routeRunDetailQuery.isError ? 'Route run not found'
      : 'Route details unavailable';
    const message = status === 401 ? 'Your session has ended. Sign in again to continue.'
      : status === 403 ? 'Your current account cannot access this route.'
      : status === 404 || !routeRunDetailQuery.isError ? 'This route could not be found in your workspace.'
      : 'We could not load the latest route details. Try again to recover the current route state.';
    return (
      <Box>
        <PageHeader title={title} subtitle="Route execution details" />
        <Alert severity="error">{message}</Alert>
        <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
          <Button component={RouterLink} to="/dispatch" variant="outlined">Back to board</Button>
          {status === 401 ? (
            <Button component={RouterLink} to="/login" variant="contained">Sign in</Button>
          ) : (
            <Button variant="contained" disabled={routeRunDetailQuery.isFetching}
              onClick={() => void routeRunDetailQuery.refetch()}>
              {routeRunDetailQuery.isFetching ? 'Retrying…' : 'Retry route details'}
            </Button>
          )}
        </Stack>
      </Box>
    );
  }

  const route = detail.routeRun;
  const active = route.status === 'in_progress';
  const closed = isRouteClosed(route.status);
  const vehicle = vehicles.data?.find(item => item.id === route.vehicleId);
  const routeDay = day(route.plannedStart || route.actualStart || detail.stops[0]?.plannedArrival);
  const heading = routeHeading(route.id, route.routeData);
  const blocker = active ? closureBlocker(detail) : closed ? null : startBlocker(detail);
  const ordered = detail.stops.map((stop, index) => ({ stop, index })).sort((a, b) =>
    Number(isStopClosed(a.stop.status)) - Number(isStopClosed(b.stop.status)) ||
    a.stop.stopSequence - b.stop.stopSequence);
  const routeMetrics = [
    route.totalDistanceKm != null && (route.totalDistanceKm * 0.621371).toFixed(1) + ' mi',
    route.totalDurationMinutes != null && route.totalDurationMinutes + ' min planned',
  ].filter(Boolean).join(' · ');
  const outstanding = detail.stops.some(stop => !isStopClosed(stop.status));
  const paused = stopMutation.isPaused || startRouteMutation.isPaused || completeRouteMutation.isPaused;
  const selectedMenuStop = detail.stops.find(stop => stop.id === menu?.stopId);

  return (
    <Box data-testid="route-run-detail-page" sx={{ overflowWrap: 'anywhere', '& .MuiButton-root': { minHeight: 44 } }}>
      <Box sx={{ px: { xs: 1.5, sm: 3, lg: 4 }, bgcolor: 'background.paper', color: 'text.primary', border: '1px solid', borderColor: 'divider', borderRadius: '12px' }}>
        <Box sx={{ pt: 0.5, pb: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
          <Button component={RouterLink} to="/dispatch" startIcon={<ChevronLeft />} sx={{ px: 0.5 }}>
            Dispatch
          </Button>
          <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1} flexWrap="wrap">
            <Stack direction="row" alignItems="center" flexWrap="wrap" gap={{ xs: 1, md: 1.5 }} sx={{ minWidth: 0 }}>
              <Typography ref={headingRef} component="h1" tabIndex={-1} title={route.id} aria-describedby="route-full-id"
                sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, fontWeight: 750, letterSpacing: '-0.03em',
                  fontSize: { xs: 20, sm: 26 }, lineHeight: 1.3, '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 3 } }}>
                <Box component="span" aria-hidden sx={{ width: 11, height: 11, borderRadius: '50%', flex: 'none',
                  bgcolor: operationalRouteColors([route]).get(route.id) }} />
                {heading}
              </Typography>
              <Chip data-testid="route-run-status-chip" label={readableStatus(route.status)}
                color={active || route.status === 'completed' ? 'primary' : 'default'} size="small"
                sx={{ fontSize: 13, height: 28 }} />
            </Stack>
            {routeMetrics && <Typography variant="body2" color="text.secondary" sx={{ display: { xs: 'none', sm: 'block' } }}>{routeMetrics}</Typography>}
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
            {[vehicle?.licensePlate || route.vehicleId || 'Vehicle unassigned', routeDay,
              fallback ? 'UTC (fleet time zone unavailable)' : timeZone.replace(/_/g, ' ')].filter(Boolean).join(' · ')}
          </Typography>
        </Box>
        {error && !actionType ? <Alert severity={error.startsWith('Tracking link copied:') ? 'success' : 'error'} sx={{ my: 1 }}>{error}</Alert> : null}
        {paused && <Alert severity="warning">Waiting for a connection. This update is not yet confirmed. Keep this page open.</Alert>}
        {session.isError && <Alert severity="warning">Permissions unavailable. Refresh to enable authorized actions.</Alert>}
        {!closed && (!active || !outstanding) && (
          <Stack direction="row" flexWrap="wrap" alignItems="center" justifyContent="space-between" gap={1}
            sx={{ py: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>
            <Typography variant="body2" role="status">
              {blocker || (active ? 'All stops recorded. This route is still open.' : 'Start the route before recording an arrival.')}
            </Typography>
            {canDispatch && !blocker && (active ? (
              <Button variant="contained" disabled={busy} onClick={() => void handleCompleteRoute()} data-testid="route-run-complete-button">Complete route</Button>
            ) : (
              <Button variant="contained" disabled={busy} onClick={() => void handleStartRoute()} data-testid="route-run-start-button">Start route</Button>
            ))}
          </Stack>
        )}
        {closed && <Typography role="status" variant="body2" sx={{ pt: 2 }}>Route closed. Stop records are read-only.</Typography>}
        {ordered.map(({ stop, index }) => {
          const terminal = isStopClosed(stop.status);
          const canRecord = canDispatch && active && !terminal;
          const arrived = stop.status === 'ARRIVED';
          const proofState = stopProof(stop);
          const variance = stop.actualArrival && stop.plannedArrival
            ? Math.round((Date.parse(stop.actualArrival) - Date.parse(stop.plannedArrival)) / 60_000) : undefined;
          return (
            <Box component="section" key={stop.id} data-testid={`route-run-stop-card-${index}`}
              sx={{ py: { xs: 2, md: 2.5 }, '& + section': { borderTop: '1px solid', borderColor: 'divider' } }}>
              <RouteStopStatusSummary mode="customer" sequence={stop.stopSequence} stopCount={detail.stops.length}
                jobLabel={stop.jobId ? 'Job ' + (stop.jobId.length > 24 ? stop.jobId.slice(0, 8) : stop.jobId.replace(/^job-/i, '')) : 'Job unavailable'}
                jobId={stop.jobId} status={stop.status}
                planned={formatWhen(stop.plannedArrival, routeDay)} arrived={formatWhen(stop.actualArrival, routeDay)}
                departed={formatWhen(stop.actualDeparture, routeDay)} variance={variance} proofLabel={proofState.label} />
              {stop.notes ? <Typography variant="body2" sx={{ mb: 1.5 }}>Latest note: {stop.notes}</Typography> : null}
              {editable && (
                <Stack direction={{ xs: 'column', md: 'row-reverse' }} justifyContent={canRecord ? 'space-between' : 'flex-end'}
                  alignItems={{ md: 'center' }} gap={1.5} sx={{ borderTop: '1px solid', borderColor: 'divider', pt: 2 }}>
                  {canRecord && (
                    <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 380, lineHeight: 1.5 }}>
                      {blocker} {proofState.reason}
                    </Typography>
                  )}
                  <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(4, max-content)' }, gap: 1,
                    '& .MuiButton-root': { px: { xs: 1, sm: 1.5 }, fontSize: 14 } }}>
                    {canRecord && !arrived && (
                      <Button variant="contained" onClick={() => void runStopAction(stop.id, 'arrived')} disabled={busy}
                        data-testid={`route-run-stop-arrived-button-${index}`}>Mark arrived</Button>
                    )}
                    {canRecord && arrived && proofState.ready && (
                      <Button variant="contained" onClick={() => void runStopAction(stop.id, 'serviced')} disabled={busy}
                        data-testid={`route-run-stop-serviced-button-${index}`}>Mark serviced</Button>
                    )}
                    <Button variant={canRecord && arrived && !proofState.ready ? 'contained' : 'outlined'} disabled={busy}
                      startIcon={<Add />} onClick={() => openAction(stop, 'proof')} data-testid={`route-run-stop-proof-button-${index}`}>Add proof</Button>
                    <Button variant="outlined" disabled={busy} onClick={() => openAction(stop, 'note')} data-testid={`route-run-stop-note-button-${index}`}>Add note</Button>
                    {canRecord && (
                      <Button disabled={busy} endIcon={<ExpandMore />} aria-haspopup="menu" aria-expanded={menu?.stopId === stop.id}
                        sx={{ gridColumn: { xs: arrived && !proofState.ready ? '1 / -1' : 'auto', sm: 'auto' } }}
                        onClick={event => setMenu({ anchor: event.currentTarget, stopId: stop.id })}>Stop actions</Button>
                    )}
                  </Box>
                </Stack>
              )}
              {completionEvidenceByStop[stop.id] ? (
                <CompletionLocationEvidencePanel evidence={completionEvidenceByStop[stop.id]} stopIndex={index} formatWhen={formatWhen} />
              ) : null}
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 2, mt: 2 }}>
                <Box sx={{ minWidth: 0 }}>
                  <Typography component="h3" variant="subtitle2" sx={{ mb: 0.5 }}>Proofs</Typography>
                  <List dense disablePadding>
                    {(proofsByStop[stop.id] || []).map((proof) => (
                      <ListItem
                        key={proof.id}
                        disableGutters
                        sx={{
                          borderBottom: '1px solid',
                          borderColor: 'divider',
                          alignItems: 'stretch',
                          flexDirection: 'column',
                        }}
                      >
                        <ListItemText
                          primary={proof.type}
                          secondary={
                            String(proof.type).toUpperCase() === 'SIGNATURE'
                              ? signatureSummary(proof, formatWhen)
                              : typeof proof.metadata?.originalName === 'string'
                                ? `${proof.metadata.originalName} • ${formatWhen(
                                    typeof proof.metadata.capturedAt === 'string'
                                      ? proof.metadata.capturedAt
                                      : proof.createdAt,
                                  )}`
                                : proof.uri
                          }
                        />
                        {String(proof.type).toUpperCase() === 'SIGNATURE' ? (
                          <SignatureProofPreview proof={proof} />
                        ) : proof.uri !== 'proof-decision' ? (
                          <Button
                            variant="outlined"
                            size="small"
                            onClick={() => void openProofFile(proof)}
                            sx={{ alignSelf: 'flex-start', mt: 0.5 }}
                          >
                            Download proof
                          </Button>
                        ) : null}
                      </ListItem>
                    ))}
                    {(proofsByStop[stop.id] || []).length === 0 ? <Box component="li" sx={{ listStyle: 'none', fontSize: 14, color: 'text.secondary' }}>No proofs captured yet.</Box> : null}
                  </List>
                </Box>
                <Box sx={{ minWidth: 0 }}>
                  <Typography component="h3" variant="subtitle2" sx={{ mb: 0.5 }}>Timeline</Typography>
                  <List dense disablePadding>
                    {(eventsByStop[stop.id] || []).map((event) => (
                      <ListItem key={event.id} disableGutters sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
                        <ListItemText primary={event.eventType} secondary={formatWhen(event.happenedAt)} />
                      </ListItem>
                    ))}
                    {(eventsByStop[stop.id] || []).length === 0 ? <Box component="li" sx={{ listStyle: 'none', fontSize: 14, color: 'text.secondary' }}>No stop events recorded yet.</Box> : null}
                  </List>
                </Box>
              </Box>
              <Box component="details" sx={{ mt: 1.5, color: 'text.secondary', fontSize: 14,
                '& summary': { cursor: 'pointer', width: 'fit-content', py: 0.75, color: 'primary.main', fontWeight: 600 } }}>
                <summary>Stop identifiers and exact times</summary>
                <div>Job: {stop.jobId || 'Not recorded'}</div>
                <div>Stop: {stop.id}</div>
                <div>Planned: {stop.plannedArrival || 'Not recorded'}</div>
                <div>Arrived: {stop.actualArrival || 'Not recorded'}</div>
                <div>Departed: {stop.actualDeparture || 'Not recorded'}</div>
                {(eventsByStop[stop.id] || []).map(event => (
                  <div key={event.id}>{readableStatus(event.eventType)}: {event.happenedAt || 'Not recorded'}</div>
                ))}
              </Box>
            </Box>
          );
        })}
      </Box>
      {menu && selectedMenuStop && active && !isStopClosed(selectedMenuStop.status) && (
        <Menu anchorEl={menu.anchor} open onClose={() => setMenu(null)}>
          <MenuItem onClick={() => openAction(selectedMenuStop, 'reschedule')}
            data-testid={`route-run-stop-reschedule-button-${detail.stops.indexOf(selectedMenuStop)}`}>Reschedule</MenuItem>
          <MenuItem onClick={() => openAction(selectedMenuStop, 'fail')}
            data-testid={`route-run-stop-fail-button-${detail.stops.indexOf(selectedMenuStop)}`}>Fail</MenuItem>
        </Menu>
      )}
      <Box sx={{ mt: 2, display: 'grid', alignItems: 'start', gap: 2, gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'repeat(2, minmax(0, 1fr))' } }}>
        <Stack spacing={2}>
          <SurfacePanel>
            <Typography component="h2" variant="h6" sx={{ mb: 1 }}>Route summary</Typography>
            <Stack spacing={0.75}>
              <Typography id="route-full-id" variant="body2">Route ID: {route.id}</Typography>
              {routeMetrics && <Typography variant="body2" sx={{ display: { sm: 'none' } }}>{routeMetrics}</Typography>}
              <Typography variant="body2">Jobs: {route.jobCount ?? 'Not recorded'}</Typography>
              <Typography variant="body2">Planned start: {formatWhen(route.plannedStart)}</Typography>
              <Typography variant="body2">Actual start: {formatWhen(route.actualStart)}</Typography>
              <Typography variant="body2">Completed: {formatWhen(route.completedAt)}</Typography>
              {canDispatch && <Button variant="outlined" sx={{ alignSelf: 'start' }} disabled={shareLinkMutation.isPending}
                onClick={() => void handleCopyTrackingLink()}>Copy tracking link</Button>}
            </Stack>
          </SurfacePanel>
          <SurfacePanel>
            <Stack direction="row" alignItems="center" flexWrap="wrap" gap={1} sx={{ mb: 1 }}>
              <Typography component="h2" variant="h6" sx={{ mr: 'auto' }}>Exceptions</Typography>
              <Button component={RouterLink} to="/exceptions">View all</Button>
              {canDispatch && <Button variant="outlined" onClick={() => setExceptionDialogOpen(true)}>New exception</Button>}
            </Stack>
            <List disablePadding>
              {(detail.exceptions || []).map((item) => (
                <ListItem key={item.id} disableGutters sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
                  <ListItemText primary={item.code} secondary={item.message} />
                  <StatusPill label={item.status} tone={statusColor(item.status) === 'error' ? 'danger' : statusColor(item.status) === 'warning' ? 'warning' : statusColor(item.status) === 'success' ? 'success' : statusColor(item.status) === 'info' ? 'info' : 'default'} />
                </ListItem>
              ))}
              {(detail.exceptions || []).length === 0 ? <Typography component="li" sx={{ listStyle: 'none' }} variant="body2" color="text.secondary">No exceptions on this route run.</Typography> : null}
            </List>
          </SurfacePanel>
        </Stack>
        <Stack spacing={2}>
          <SurfacePanel>
            <Typography component="h2" variant="h6" sx={{ mb: 1 }}>
              Customer Communications
            </Typography>
            <List disablePadding>
              {(detail.notificationDeliveries || []).map((delivery) => (
                <ListItem
                  key={delivery.id}
                  disableGutters
                  sx={{
                    borderBottom: '1px solid',
                    borderColor: 'divider',
                    alignItems: 'flex-start',
                  }}
                >
                  <ListItemText
                    primary={delivery.eventType.replace(/_/g, ' ')}
                    secondary={`${deliverySummary(delivery, formatWhen)}\n${delivery.message}`}
                    secondaryTypographyProps={{ sx: { whiteSpace: 'pre-line' } }}
                  />
                  <Chip
                    label={delivery.status}
                    size="small"
                    color={statusColor(delivery.status)}
                  />
                </ListItem>
              ))}
              {(detail.notificationDeliveries || []).length === 0 ? (
                <Typography component="li" sx={{ listStyle: 'none' }} variant="body2" color="text.secondary">
                  No customer notifications have been logged for this route run yet.
                </Typography>
              ) : null}
            </List>
          </SurfacePanel>
          <SurfacePanel>
            <Typography component="h2" variant="h6" sx={{ mb: 1 }}>
              Driver Messages
            </Typography>
            {routeMessagesQuery.isError ? (
              <Alert severity="warning" sx={{ mb: 1 }} action={
                <Button color="inherit" disabled={routeMessagesQuery.isFetching}
                  onClick={() => void routeMessagesQuery.refetch()}>Retry messages</Button>
              }>
                Messages could not be refreshed. Any messages shown may be out of date.
              </Alert>
            ) : routeMessagesQuery.isLoading ? (
              <Typography role="status" variant="body2">Loading messages…</Typography>
            ) : null}
            <List ref={receiptList} disablePadding>
              {routeMessages.map((message) => (
                <ListItem
                  key={message.id}
                  disableGutters
                  sx={{
                    borderBottom: '1px solid',
                    borderColor: 'divider',
                    alignItems: 'flex-start',
                  }}
                >
                  <ListItemText
                    primary={
                      String(message.senderRole).toUpperCase() === 'DRIVER'
                        ? 'Driver'
                        : 'Dispatch'
                    }
                    secondary={<span data-receipt-id={message.id}>{formatWhen(message.createdAt)}{'\n'}{message.body}</span>}
                    secondaryTypographyProps={{ sx: { whiteSpace: 'pre-line' } }}
                  />
                  <Chip
                    label={
                      String(message.senderRole).toUpperCase() === 'DRIVER'
                        ? message.readByDispatchAt
                          ? 'read'
                          : 'new'
                        : message.readByDriverAt
                          ? 'read'
                          : 'sent'
                    }
                    size="small"
                    color={
                      String(message.senderRole).toUpperCase() === 'DRIVER' &&
                      !message.readByDispatchAt
                        ? 'warning'
                        : 'default'
                    }
                  />
                </ListItem>
              ))}
              {routeMessages.length === 0 && !routeMessagesQuery.isError && !routeMessagesQuery.isLoading ? (
                <Typography component="li" variant="body2" color="text.secondary" sx={{ listStyle: 'none' }}>
                  No driver-dispatch messages have been sent for this route yet.
                </Typography>
              ) : null}
            </List>
            {canDispatch && <Stack direction={{ xs: 'column', md: 'row' }} spacing={1} sx={{ mt: 1.5 }}>
              <TextField
                label="Message driver"
                value={routeMessageDraft}
                onChange={(event) => setRouteMessageDraft(event.target.value)}
                fullWidth
                multiline
                maxRows={3}
              />
              <Button
                variant="contained"
                onClick={() => void handleSendRouteMessage()}
                disabled={!routeMessageDraft.trim() || createMessageMutation.isPending}
              >
                Send
              </Button>
            </Stack>}
          </SurfacePanel>
        </Stack>
      </Box>

      <Dialog open={Boolean(actionStop && actionType)} onClose={busy ? undefined : dismissAction} fullWidth maxWidth="sm">
        <DialogTitle>
          {actionType === 'note' ? 'Add Stop Note' : null}
          {actionType === 'proof' ? 'Attach Proof' : null}
          {actionType === 'fail' ? 'Fail Stop' : null}
          {actionType === 'reschedule' ? 'Reschedule Stop' : null}
        </DialogTitle>
        <DialogContent>
          {error && <Alert severity="error">{error}</Alert>}
          {paused && <Alert severity="warning">Waiting for a connection. Keep this page open until the update is confirmed.</Alert>}
          {!canSave && <Alert severity="warning">This stop has changed. Close this dialog to review it.</Alert>}
          {actionType === 'proof' ? (
            <Stack spacing={2} sx={{ mt: 1 }}>
              <TextField label="Proof type" select value={fileType}
                onChange={event => setFileType(event.target.value === 'BOL' ? 'BOL' : 'DOCUMENT')}>
                <MenuItem value="DOCUMENT">Document</MenuItem>
                <MenuItem value="BOL">Bill of lading</MenuItem>
              </TextField>
              <TextField type="file" label="Proof file" InputLabelProps={{ shrink: true }}
                inputProps={{ accept: 'application/pdf,image/png,image/jpeg,image/webp' }}
                onChange={event => setFile((event.target as HTMLInputElement).files?.[0] ?? null)}
                helperText="PDF, PNG, JPEG or WebP. Uploading a file does not replace a required signature." />
            </Stack>
          ) : (
            <TextField fullWidth multiline minRows={4} label="Details" value={inputValue}
              onChange={event => setInputValue(event.target.value)} sx={{ mt: 1 }} />
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={dismissAction} disabled={busy}>Cancel</Button>
          <Button variant="contained" onClick={() => void submitModalAction()}
            disabled={busy || !canSave || (actionType === 'proof' ? !file : !inputValue.trim())}>
            Save
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={exceptionDialogOpen} onClose={() => setExceptionDialogOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>Create Exception</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }}>
          <TextField
            select
            label="Related stop"
            value={exceptionStopId}
            onChange={(event) => setExceptionStopId(event.target.value)}
            fullWidth
          >
            <MenuItem value="">Route-level issue</MenuItem>
            {(detail.stops || []).map((stop) => (
              <MenuItem key={stop.id} value={stop.id}>
                Stop {stop.stopSequence} • {stop.jobId}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label="Code"
            value={exceptionCode}
            onChange={(event) => setExceptionCode(event.target.value)}
            placeholder="DELAY"
            fullWidth
          />
          <TextField
            label="Message"
            value={exceptionMessage}
            onChange={(event) => setExceptionMessage(event.target.value)}
            multiline
            minRows={4}
            fullWidth
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setExceptionDialogOpen(false)}>Cancel</Button>
          <Button
            variant="contained"
            onClick={() => void handleCreateException()}
            disabled={!exceptionCode.trim() || !exceptionMessage.trim()}
          >
            Create exception
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
