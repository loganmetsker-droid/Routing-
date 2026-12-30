import { useVisibleReceipts } from '../features/dispatch/useVisibleReceipts';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent,
} from 'react';
import {
  Chat,
  CheckCircle,
  Close,
  Description,
  Draw,
  FactCheck,
  ListAlt,
  MyLocation,
  Navigation,
  Place,
  Send,
  UploadFile,
  Visibility,
  VisibilityOff,
  VpnKey,
} from '@mui/icons-material';
import {
  Alert,
  Badge,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Drawer,
  IconButton,
  LinearProgress,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import { useParams } from '../router';
import { useCurrentOrganizationQuery } from '../services/organizationsApi';
import { resolvePodTimezone } from './podPresentation';
import { isRouteClosed, isStopClosed, readableStatus, routeClock, routeHeading } from '../features/dispatch/utils/routeStopPresentation';
import { StatusPill } from '../components/StatusPill';
import { SurfacePanel } from '../components/SurfacePanel';
import LoadingState from '../components/ui/LoadingState';
import {
  getRouteRunsErrorMessage,
  type ProofArtifactRecord,
  type RouteRunMessageRecord,
  type RouteRunStopRecord,
  useCreateRouteRunMessageMutation,

  useRouteRunDetailQuery,
  useRouteRunMessagesQuery,
  useRouteRunStopMutation,
} from '../features/dispatch/api/routeRunsApi';
import { appendSignaturePoint, isValidSignatureProofMetadata, parseSignatureStrokes, startSignatureStroke } from '../features/dispatch/signatureProof';
import { proofFileAccept, proofFileHelp, proofFileSelectionError } from '../features/dispatch/proofUploadSelection';
import { proofRetry, type ProofKind } from '../features/dispatch/proofRetry';
import { sendDriverTelemetry } from '../services/trackingApi';
import { fleetDesk } from '../theme/operationalTheme';

type SignaturePoint = { x: number; y: number };
type SignatureStroke = SignaturePoint[];
type ProofRequirement = 'required' | 'optional' | 'not_required' | 'unknown';

function statusTone(status: string): 'default' | 'success' | 'warning' | 'danger' | 'info' {
  const normalized = String(status || '').toLowerCase();
  if (['completed', 'serviced'].includes(normalized)) return 'success';
  if (['failed', 'cancelled'].includes(normalized)) return 'danger';
  if (['in_progress', 'assigned', 'arrived', 'dispatched'].includes(normalized)) return 'info';
  if (['planned', 'pending', 'ready_for_dispatch', 'rescheduled'].includes(normalized)) return 'warning';
  return 'default';
}

function statusChipColor(status: string): 'default' | 'success' | 'warning' | 'error' | 'info' {
  const tone = statusTone(status);
  return tone === 'danger' ? 'error' : tone;
}

function hasStopArrived(stop?: RouteRunStopRecord | null) {
  if (!stop) return false;
  return Boolean(stop.actualArrival) || String(stop.status).toUpperCase() === 'ARRIVED';
}

function buildMapUrl(stop?: RouteRunStopRecord | null) {
  const location = stop?.presentation?.location;
  if (location) {
    return `https://maps.google.com/?q=${location.latitude},${location.longitude}`;
  }
  const address = stop?.presentation?.address;
  return address ? `https://maps.google.com/?q=${encodeURIComponent(address)}` : null;
}

function getRequirementLabel(requirement: ProofRequirement) {
  if (requirement === 'required') return 'Required';
  if (requirement === 'optional') return 'Ask driver';
  if (requirement === 'unknown') return 'Unknown';
  return 'Not needed';
}

function getSignaturePreview(proof: ProofArtifactRecord, formatWhen: ReturnType<typeof routeClock>['when']) {
  const metadata = proof.metadata || {};
  const signerName = typeof metadata.signerName === 'string' ? metadata.signerName : 'Signature';
  const capturedAt = typeof metadata.capturedAt === 'string' ? metadata.capturedAt : proof.createdAt;
  return `${signerName}${capturedAt ? ` • ${formatWhen(capturedAt)}` : ''}`;
}

const driverPrimaryButtonSx = {
  minHeight: 56,
  borderRadius: 1.5,
  fontSize: '1rem',
  '& .MuiButton-startIcon svg, & .MuiButton-endIcon svg': {
    fontSize: 26,
  },
} as const;

const driverSecondaryButtonSx = {
  minHeight: 48,
  borderRadius: 1.5,
  fontSize: '0.95rem',
  '& .MuiButton-startIcon svg': {
    fontSize: 22,
  },
} as const;

const driverIconButtonSx = {
  width: 44,
  height: 44,
  color: 'text.primary',
  border: '1px solid', borderColor: 'divider',
  bgcolor: 'background.paper',
  '&:hover': {
    bgcolor: 'action.hover',
  },
} as const;

function SignatureCapture({
  onAccept,
  busy,
}: {
  busy: boolean;
  onAccept: (payload: {
    signerName: string;
    strokes: Array<Array<{ x: number; y: number }>>;
  }) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const [strokes, setStrokes] = useState<SignatureStroke[]>([]);
  const [signerName, setSignerName] = useState('');
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);

  const getPoint = (event: PointerEvent<HTMLCanvasElement>): SignaturePoint => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) * canvas.width) / rect.width,
      y: ((event.clientY - rect.top) * canvas.height) / rect.height,
    };
  };

  const drawLine = (from: SignaturePoint, to: SignaturePoint) => {
    const context = canvasRef.current?.getContext('2d');
    if (!context) return;
    context.strokeStyle = '#F7EFE4';
    context.lineWidth = 3.5;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
  };

  const clear = () => {
    const canvas = canvasRef.current;
    canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    setStrokes([]);
    setCaptureNotice(null);
  };

  const start = (event: PointerEvent<HTMLCanvasElement>) => {
    if (strokes.length >= 64) {
      setCaptureNotice('Maximum stroke count reached. Accept this signature or clear it and sign again.');
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    drawingRef.current = true;
    const point = getPoint(event);
    setCaptureNotice(null);
    setStrokes((current) => startSignatureStroke(current, point));
  };

  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const point = getPoint(event);
    setStrokes((current) => {
      const next = current.slice();
      const active = next[next.length - 1] || [];
      const previous = active[active.length - 1];
      if (previous) drawLine(previous, point);
      return appendSignaturePoint(next, point);
    });
  };

  const stop = () => {
    drawingRef.current = false;
  };

  const normalizedStrokes = strokes.map((stroke) =>
    stroke.map((point) => ({
      x: Number(Math.min(1, Math.max(0, point.x / 600)).toFixed(4)),
      y: Number(Math.min(1, Math.max(0, point.y / 220)).toFixed(4)),
    })),
  );
  const validStrokes = parseSignatureStrokes(normalizedStrokes);

  const accept = () => {
    if (!validStrokes) return;
    onAccept({
      signerName: signerName.trim(),
      strokes: validStrokes,
    });
  };

  return (
    <Stack spacing={2}>
      <TextField
        label="Signer name"
        value={signerName}
        onChange={(event) => setSignerName(event.target.value)}
        inputProps={{ maxLength: 200 }}
        fullWidth
        autoFocus
      />
      <Box
        component="canvas"
        aria-label="Signature canvas"
        ref={canvasRef}
        width={600}
        height={220}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={stop}
        onPointerCancel={stop}
        sx={{
          width: '100%',
          height: { xs: 176, sm: 220 },
          borderRadius: 1,
          border: '1px solid rgba(255,255,255,0.22)',
          bgcolor: '#17120F',
          touchAction: 'none',
        }}
      />
      {captureNotice && <Typography variant="caption" color="error">{captureNotice}</Typography>}
      {strokes.length > 0 && !validStrokes && !captureNotice && (
        <Typography variant="caption" color="text.secondary">
          Draw a continuous signature before accepting it.
        </Typography>
      )}
      <Stack direction="row" spacing={1}>
        <Button variant="outlined" onClick={clear} disabled={busy} fullWidth sx={driverSecondaryButtonSx}>
          Clear
        </Button>
        <Button
          variant="contained"
          onClick={accept}
          fullWidth
          disabled={busy || !signerName.trim() || signerName.trim().length > 200 || !validStrokes}
          sx={driverSecondaryButtonSx}
        >
          Accept signature
        </Button>
      </Stack>
    </Stack>
  );
}

// A refreshed route can advance while a drawer is open. Never present the
// previous stop's draft for submission to the new one, even for one render.
function useStopDraft(routeId: string, stopId: string | undefined, unavailable: boolean) {
  const [draft, setDraft] = useState<{ routeId: string; stopId?: string; text: string } | null>(null);
  const current = !unavailable && draft?.routeId === routeId && draft.stopId === stopId;
  if (draft && !current) setDraft(null);

  return [
    current ? draft.text : '',
    (text: string) => setDraft({ routeId, stopId, text }),
    // A late success must not erase text typed since the request started.
    () => setDraft(latest => latest === draft ? null : latest),
  ] as const;
}

export default function DriverRouteRunPage() {
  const { id = '' } = useParams();
  const routeRunQuery = useRouteRunDetailQuery(id);
  const [manualCheck, setManualCheck] = useState<{ id: string; at: number } | null>(null);
  const refreshRoute = async () => {
    setManualCheck(null);
    const result = await routeRunQuery.refetch();
    if (result.isSuccess && result.fetchStatus === 'idle' && result.data.routeRun.id === id) {
      setManualCheck({ id, at: result.dataUpdatedAt });
    }
  };
  const messagesQuery = useRouteRunMessagesQuery(id);
  const organization = useCurrentOrganizationQuery();
  const { timeZone } = resolvePodTimezone(organization.data?.serviceTimezone);
  const { when: formatWhen } = useMemo(() => routeClock(timeZone), [timeZone]);
  const stopMutation = useRouteRunStopMutation();
  const createMessageMutation = useCreateRouteRunMessageMutation();

  const bolInputRef = useRef<HTMLInputElement | null>(null);
  const documentInputRef = useRef<HTMLInputElement | null>(null);
  const [signatureStop, setSignatureStop] = useState<RouteRunStopRecord | null>(null);
  const [messageDrawerOpen, setMessageDrawerOpen] = useState(false);
  const [detailsDrawerOpen, setDetailsDrawerOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealedCode, setRevealedCode] = useState<{ routeId: string; stopId: string; code: string } | null>(null);

  const detail = routeRunQuery.data ?? null;
  const routeRun = detail?.routeRun ?? null;
  const orderedStops = useMemo(
    () =>
      (detail?.stops || [])
        .slice()
        .sort((left, right) => left.stopSequence - right.stopSequence),
    [detail?.stops],
  );
  const completedStops = orderedStops.filter((stop) => isStopClosed(stop.status)).length;
  const routeStatus = routeRun?.status.toLowerCase();
  const terminalRoute = isRouteClosed(routeStatus || '');
  const started = routeStatus === 'in_progress';
  const paused = stopMutation.isPaused || createMessageMutation.isPaused;
  const syncing = stopMutation.isPending || createMessageMutation.isPending;
  const syncNotice = syncing && (
    <Alert role="status" severity={paused ? 'warning' : 'info'}>
      {paused ? 'Waiting for a connection. Keep this screen open. Your update is not confirmed yet.' : 'Saving… Wait for confirmation before continuing.'}
    </Alert>
  );
  const nextStop = terminalRoute ? null : orderedStops.find((stop) => !isStopClosed(stop.status)) || null;
  const [noteDraft, setNoteDraft, clearSavedNote] = useStopDraft(id, nextStop?.id, routeRunQuery.isError);
  const [messageDraft, setMessageDraft, clearSentMessage] = useStopDraft(id, nextStop?.id, routeRunQuery.isError);
  const capture = useMemo(() => proofRetry(nextStop?.id ?? '', id, routeRun?.driverId ?? '', routeRun?.organizationId ?? ''),
    [nextStop?.id, id, routeRun?.driverId, routeRun?.organizationId]);
  const [retry, setRetry] = useState<{ capture: typeof capture; kind: ProofKind | 'CHECK' } | null>(null);
  const retryKind = retry?.capture === capture ? retry.kind : null;
  const { refetch } = routeRunQuery;
  const refreshProof = useCallback(async (proofId: string) => {
    const fresh = await refetch();
    return fresh.isSuccess && fresh.data.proofArtifacts.some(p => p.id === proofId && p.routeRunStopId === nextStop?.id);
  }, [refetch, nextStop?.id]);
  const currentCapture = useRef(capture);
  const checkProof = useCallback(async (failure?: unknown) => {
    try {
      const pending = capture.pending();
      if (!pending) {
        if (failure) setError(getRouteRunsErrorMessage(failure));
        return;
      }
      const result = await capture.reconcile(refreshProof);
      if (currentCapture.current !== capture || !result) return;
      if (result === 'missing') {
        setRetry({ capture, kind: pending.kind });
        setError(pending.kind === 'SIGNATURE'
          ? 'Signature not confirmed. Accept again to retry the same signature.'
          : 'Upload not confirmed. Select the same file to retry.');
      } else {
        setRetry(null);
        setError(null);
        setSignatureStop(null);
        setNotice('Proof already saved. No need to upload it again.');
      }
    } catch {
      if (currentCapture.current === capture) {
        setRetry({ capture, kind: 'CHECK' });
        setError('Unable to confirm proof. Check saved proof or contact dispatch before continuing.');
      }
    }
  }, [capture, refreshProof]);
  useEffect(() => {
    currentCapture.current = capture;
    if (nextStop?.id && started) void checkProof();
  }, [capture, checkProof, nextStop?.id, started]);

  const currentAccessCode = nextStop?.presentation?.access?.code;
  // A recipient may be holding the phone as soon as the signature dialog opens.
  // Remove the code from the underlying page in the same render, not after the transition.
  const showAccessCode = Boolean(!messageDrawerOpen && !detailsDrawerOpen && !signatureStop &&
    !routeRunQuery.isError && currentAccessCode && revealedCode?.routeId === id &&
    revealedCode?.stopId === nextStop?.id && revealedCode?.code === currentAccessCode);
  if (revealedCode && !showAccessCode) setRevealedCode(null);
  const noNextStopTitle = routeStatus === 'completed' ? 'Route complete'
    : terminalRoute ? 'Route closed'
    : orderedStops.length ? 'No remaining stops' : 'No stops assigned';
  const progress = orderedStops.length ? Math.round((completedStops / orderedStops.length) * 100) : 0;
  const mapUrl = buildMapUrl(nextStop);
  const vehicleOperatingRules = detail?.vehicleOperatingRules || [];

  const proofsByStop = useMemo(() => {
    const proofs = detail?.proofArtifacts || [];
    return proofs.reduce<Record<string, ProofArtifactRecord[]>>((acc, proof) => {
      acc[proof.routeRunStopId] = [...(acc[proof.routeRunStopId] || []), proof];
      return acc;
    }, {});
  }, [detail?.proofArtifacts]);

  const messages: RouteRunMessageRecord[] =
    messagesQuery.data?.messages || detail?.messages || [];
  const unreadCount = messagesQuery.data?.unreadCount || 0;
  const nextStopProofs = nextStop ? proofsByStop[nextStop.id] || [] : [];
  const proofRequirements = nextStop?.proofRequirements || {
    signature: nextStop?.proofRequired === true ? 'required' : nextStop?.proofRequired === false ? 'not_required' : 'unknown',
    bol: 'unknown',
    documents: 'unknown',
  };
  const signatureCaptured =
    Boolean(nextStop?.proofStatus?.signatureCaptured) ||
    nextStopProofs.some((proof) => String(proof.type).toUpperCase() === 'SIGNATURE' &&
      isValidSignatureProofMetadata(proof.metadata));
  const bolCaptured =
    Boolean(nextStop?.proofStatus?.bolCaptured) ||
    nextStopProofs.some((proof) => String(proof.type).toUpperCase() === 'BOL');
  const documentsCaptured =
    Boolean(nextStop?.proofStatus?.documentsCaptured) ||
    nextStopProofs.some((proof) => String(proof.type).toUpperCase() === 'DOCUMENT');
  const bolSkipped =
    Boolean(nextStop?.proofStatus?.bolSkipped) ||
    nextStopProofs.some((proof) => String(proof.type).toUpperCase() === 'BOL_DECISION');
  const documentsSkipped =
    Boolean(nextStop?.proofStatus?.documentsSkipped) ||
    nextStopProofs.some((proof) => String(proof.type).toUpperCase() === 'DOCUMENTS_DECISION');
  const arrived = hasStopArrived(nextStop);
  const signatureComplete =
    proofRequirements.signature !== 'unknown' &&
    (proofRequirements.signature !== 'required' || signatureCaptured);
  const bolComplete =
    proofRequirements.bol !== 'unknown' &&
    (proofRequirements.bol === 'not_required' || bolCaptured || (proofRequirements.bol === 'optional' && bolSkipped));
  const documentsComplete =
    proofRequirements.documents !== 'unknown' &&
    (proofRequirements.documents === 'not_required' ||
      documentsCaptured ||
      (proofRequirements.documents === 'optional' && documentsSkipped));
  const proofPromptsComplete = signatureComplete && bolComplete && documentsComplete;
  const canDepart = Boolean(started && nextStop && arrived && proofPromptsComplete);

  const currentStage = !nextStop
    ? 'complete'
    : !arrived
      ? 'arrive'
      : proofRequirements.signature === 'required' && !signatureCaptured
        ? 'signature'
        : !bolComplete
          ? 'bol'
          : !documentsComplete
            ? 'documents'
            : 'depart';

  const receiptList = useVisibleReceipts(id, messages, 'DRIVER', messageDrawerOpen);

  useEffect(() => {
    const conceal = () => setRevealedCode(null);
    document.addEventListener('visibilitychange', conceal);
    window.addEventListener('blur', conceal);
    window.addEventListener('pagehide', conceal);
    return () => {
      document.removeEventListener('visibilitychange', conceal);
      window.removeEventListener('blur', conceal);
      window.removeEventListener('pagehide', conceal);
    };
  }, []);

  const checkReceiptButton = retryKind === 'CHECK' && (
    <Button onClick={() => void checkProof()} disabled={syncing}>Check saved proof</Button>
  );

  const runStopAction = async (stopId: string, action: 'arrived' | 'serviced') => {
    if (!started || stopMutation.isPending || nextStop?.id !== stopId || (action === 'arrived' && arrived)) return;
    if (action === 'serviced' && !canDepart) {
      setError('Finish the required stop steps before departing.');
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await stopMutation.mutateAsync({
        routeRunId: id,
        stopId,
        kind: action,
      });
      setNotice(action === 'arrived' ? 'Arrival recorded.' : 'Departure recorded.');
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const saveNote = async () => {
    if (!nextStop || !noteDraft.trim()) return;
    setError(null);
    try {
      await stopMutation.mutateAsync({
        routeRunId: id,
        stopId: nextStop.id,
        kind: 'note',
        value: noteDraft.trim(),
      });
      clearSavedNote();
      setNotice('Note saved.');
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const saveSignature = async (payload: {
    signerName: string;
    strokes: Array<Array<{ x: number; y: number }>>;
  }) => {
    if (!signatureStop || !started || stopMutation.isPending || signatureStop.id !== nextStop?.id) return;
    setError(null);
    try {
      const confirmed = await capture.run('SIGNATURE', (actionId, capturedAt) => stopMutation.mutateAsync({
        routeRunId: id,
        stopId: signatureStop.id,
        kind: 'proof',
        proof: {
          actionId,
          type: 'SIGNATURE',
          uri: 'inline-signature',
          metadata: { source: 'driver-pwa', signerName: payload.signerName, capturedAt, strokes: payload.strokes },
        },
      }), refreshProof);
      if (!confirmed) return;
      setRetry(null);
      setSignatureStop(null);
      setNotice(confirmed === 'recovered'
        ? 'Previous signature confirmed. The new signature was not submitted.'
        : 'Signature captured.');
    } catch (failure) {
      await checkProof(failure);
    }
  };

  const uploadProofFile = async (type: 'BOL' | 'DOCUMENT', file?: File | null) => {
    if (!nextStop || !file || !started || stopMutation.isPending) return;
    setNotice(null);
    const selectionError = proofFileSelectionError(file);
    setError(selectionError);
    if (selectionError) return;
    try {
      const confirmed = await capture.run(type, (actionId, capturedAt) => stopMutation.mutateAsync({
        routeRunId: id,
        stopId: nextStop.id,
        kind: 'proofFile',
        proofFile: { actionId, type, file, metadata: { source: 'driver-pwa', capturedAt } },
      }), refreshProof);
      if (!confirmed) return;
      setRetry(null);
      if (confirmed === 'recovered') {
        setNotice(type === 'BOL'
          ? 'Previous BOL confirmed. This selection was not uploaded.'
          : 'Previous document confirmed. To add a different document, select it again.');
        return;
      }
      setNotice(type === 'BOL' ? 'BOL uploaded.' : 'Document uploaded.');
    } catch (failure) {
      await checkProof(failure);
    }
  };

  const recordProofDecision = async (type: 'BOL' | 'DOCUMENTS') => {
    if (!nextStop) return;
    setError(null);
    setNotice(null);
    try {
      await stopMutation.mutateAsync({
        routeRunId: id,
        stopId: nextStop.id,
        kind: 'proofDecision',
        proofDecision: {
          type,
          required: false,
          reason: type === 'BOL' ? 'No BOL needed' : 'No extra documents needed',
        },
      });
      setNotice(type === 'BOL' ? 'BOL marked not needed.' : 'Documents marked not needed.');
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const sendMessage = async () => {
    if (!messageDraft.trim()) return;
    setError(null);
    try {
      await createMessageMutation.mutateAsync({
        routeRunId: id,
        payload: {
          body: messageDraft.trim(),
          routeRunStopId: nextStop?.id || null,
        },
      });
      clearSentMessage();
    } catch (err: unknown) {
      setError(getRouteRunsErrorMessage(err));
    }
  };

  const shareLocation = async () => {
    if (!routeRun?.vehicleId) {
      setError('Vehicle is not assigned yet, so location cannot be shared.');
      return;
    }
    if (!navigator.geolocation) {
      setError('Location sharing is not available in this browser.');
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const position = await new Promise<GeolocationPosition>((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 10000,
          maximumAge: 0,
        }),
      );
      await sendDriverTelemetry({
        vehicleId: routeRun.vehicleId,
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        timestamp: new Date(position.timestamp).toISOString(),
        speed: position.coords.speed,
        heading: position.coords.heading,
        metadata: {
          source: 'driver-pwa', routeRunId: id,
          ...(Number.isFinite(position.coords.accuracy) && position.coords.accuracy >= 0
            ? { accuracyMeters: position.coords.accuracy } : {}),
        },
      });
      setNotice('Location shared with dispatch.');
    } catch (err: unknown) {
      setError(err && typeof err === 'object' && 'code' in err && err.code === 1
        ? 'Location permission denied. Allow location for this site in browser settings, then try again.'
        : err instanceof Error ? err.message : 'Unable to share location.');
    }
  };

  const onProofFileChange =
    (type: 'BOL' | 'DOCUMENT') => (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      const activeInput = (type === 'BOL' ? bolInputRef : documentInputRef).current;
      // A native file picker can remain open as the route refreshes. Never
      // apply a selection returned for an input from an earlier stop.
      if (input !== activeInput || !input.isConnected) return;
      const file = input.files?.[0];
      input.value = '';
      void uploadProofFile(type, file);
    };

  const renderStep = () => {
    const refresh = (
      <>
        <Button variant="outlined" onClick={() => void refreshRoute()}
          disabled={routeRunQuery.isFetching || syncing} sx={driverSecondaryButtonSx}>
          {routeRunQuery.isFetching ? 'Checking route…' : 'Refresh route'}
        </Button>
        {!routeRunQuery.isFetching && manualCheck?.id === id && manualCheck.at === routeRunQuery.dataUpdatedAt && (
          <Typography role="status" variant="caption" color="text.secondary">Route refreshed.</Typography>
        )}
      </>
    );
    if (!nextStop) {
      const allRecorded = orderedStops.length > 0 && completedStops === orderedStops.length;
      return (
        <Stack spacing={1.2} alignItems="stretch" role="status">
          {routeStatus === 'completed' && <CheckCircle color="primary" sx={{ fontSize: 42 }} />}
          <Typography component="h2" variant="h5">
            {terminalRoute ? 'Route closed' : allRecorded ? 'All stops recorded' : 'Waiting for assignment'}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {terminalRoute
              ? completedStops < orderedStops.length ? 'Contact dispatch about remaining work.'
                : 'Check with dispatch for your next assignment.'
              : allRecorded ? 'The route is still open. Dispatch will review the outcomes and close the route. No need to repeat proof.'
                : 'Check with dispatch for your next assignment.'}
          </Typography>
          {!terminalRoute && refresh}
        </Stack>
      );
    }
    if (!started) {
      return (
        <Stack spacing={1.2}>
          <Typography component="h2" variant="h5">Waiting for dispatch</Typography>
          <Typography variant="body2" color="text.secondary">
            Dispatch must start this route before you can record an arrival. Refresh to check its status.
          </Typography>
          {refresh}
        </Stack>
      );
    }
    if (arrived && Object.values(proofRequirements).includes('unknown')) {
      return (
        <Stack spacing={1.2}>
          <Typography component="h2" variant="h5">Proof requirements unavailable</Typography>
          <Typography variant="body2">Refresh or contact dispatch before departing. Keep any proof already recorded.</Typography>
          {refresh}
        </Stack>
      );
    }

    if (currentStage === 'arrive') {
      return (
        <Stack spacing={1.2}>
          <Typography variant="overline" color="text.secondary">
            Step 1
          </Typography>
          <Typography variant="h5">Arrive</Typography>
          <Typography variant="body2" color="text.secondary">
            Tap once parked at the customer stop.
          </Typography>
          <Button
            variant="contained"
            size="large"
            onClick={() => void runStopAction(nextStop.id, 'arrived')}
            disabled={stopMutation.isPending}
            fullWidth
            sx={driverPrimaryButtonSx}
          >
            Arrive
          </Button>
        </Stack>
      );
    }

    if (currentStage === 'signature') {
      return (
        <Stack spacing={1.2}>
          <Stack direction="row" alignItems="center" spacing={1}>
            <Draw sx={{ color: 'primary.main' }} />
            <Typography variant="h5">Capture signature</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary">
            This customer requires a signature before departure.
          </Typography>
          <Button
            variant="contained"
            size="large"
            startIcon={<Draw />}
            onClick={() => setSignatureStop(nextStop)}
            disabled={stopMutation.isPending}
            fullWidth
            sx={driverPrimaryButtonSx}
          >
            Capture signature
          </Button>
        </Stack>
      );
    }

    if (currentStage === 'bol') {
      return (
        <Stack spacing={1.2}>
          <Stack direction="row" alignItems="center" spacing={1}>
            <Description sx={{ color: 'primary.main' }} />
            <Typography variant="h5">BOL</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary">
            Upload the BOL or mark that one is not needed for this stop.
          </Typography>
          <Typography variant="caption" color="text.secondary">{proofFileHelp}</Typography>
          <input
            key={`${id}:${nextStop?.id}:bol`}
            ref={bolInputRef}
            aria-label="BOL file"
            hidden
            type="file"
            accept={proofFileAccept}
            onChange={onProofFileChange('BOL')}
          />
          <Button
            variant="contained"
            size="large"
            startIcon={<UploadFile />}
            onClick={() => bolInputRef.current?.click()}
            disabled={stopMutation.isPending}
            fullWidth
            sx={driverPrimaryButtonSx}
          >
            {retryKind === 'BOL' ? 'Retry BOL upload' : 'Upload BOL'}
          </Button>
          {proofRequirements.bol !== 'required' ? (
            <Button
              variant="outlined"
              size="large"
              onClick={() => void recordProofDecision('BOL')}
              disabled={stopMutation.isPending}
              fullWidth
              sx={driverSecondaryButtonSx}
            >
              No BOL needed
            </Button>
          ) : null}
        </Stack>
      );
    }

    if (currentStage === 'documents') {
      return (
        <Stack spacing={1.2}>
          <Stack direction="row" alignItems="center" spacing={1}>
            <FactCheck sx={{ color: 'primary.main' }} />
            <Typography variant="h5">Extra documents</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary">
            Upload any extra documents or mark that none are needed.
          </Typography>
          <Typography variant="caption" color="text.secondary">{proofFileHelp}</Typography>
          <input
            key={`${id}:${nextStop?.id}:document`}
            ref={documentInputRef}
            aria-label="Document file"
            hidden
            type="file"
            accept={proofFileAccept}
            onChange={onProofFileChange('DOCUMENT')}
          />
          <Button
            variant="contained"
            size="large"
            startIcon={<UploadFile />}
            onClick={() => documentInputRef.current?.click()}
            disabled={stopMutation.isPending}
            fullWidth
            sx={driverPrimaryButtonSx}
          >
            {retryKind === 'DOCUMENT' ? 'Retry document upload' : 'Upload document'}
          </Button>
          {proofRequirements.documents !== 'required' ? (
            <Button
              variant="outlined"
              size="large"
              onClick={() => void recordProofDecision('DOCUMENTS')}
              disabled={stopMutation.isPending}
              fullWidth
              sx={driverSecondaryButtonSx}
            >
              No documents needed
            </Button>
          ) : null}
        </Stack>
      );
    }

    return (
      <Stack spacing={1.2}>
        <Stack direction="row" alignItems="center" spacing={1}>
          <CheckCircle color="success" />
          <Typography variant="h5">Ready to depart</Typography>
        </Stack>
        <Stack direction="row" spacing={0.8} flexWrap="wrap" useFlexGap>
          <Chip size="small" color={signatureCaptured ? 'success' : 'default'} label="Signature" />
          <Chip size="small" color={bolCaptured || bolSkipped ? 'success' : 'default'} label="BOL" />
          <Chip size="small" color={documentsCaptured || documentsSkipped ? 'success' : 'default'} label="Documents" />
        </Stack>
        <Button
          variant="contained"
          color="success"
          size="large"
          onClick={() => void runStopAction(nextStop.id, 'serviced')}
          disabled={stopMutation.isPending || !canDepart}
          fullWidth
          sx={driverPrimaryButtonSx}
        >
          Depart
        </Button>
        {documentsCaptured && (
          <>
            <input key={`${id}:${nextStop?.id}:additional`} ref={documentInputRef}
              aria-label="Additional document file" type="file" hidden accept={proofFileAccept}
              onChange={onProofFileChange('DOCUMENT')} />
            <Button onClick={() => documentInputRef.current?.click()} disabled={syncing} sx={driverSecondaryButtonSx}>
              {retryKind === 'DOCUMENT' ? 'Retry document upload' : 'Upload another document'}
            </Button>
          </>
        )}
      </Stack>
    );
  };

  if (routeRunQuery.isLoading) {
    return <LoadingState label="Loading route run..." minHeight="50vh" />;
  }

  if (!routeRun || routeRunQuery.isError) {
    return (
      <SurfacePanel>
        <Typography variant="h5">Route run unavailable</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          The requested route run could not be loaded for this driver.
        </Typography>
        <Button variant="outlined" onClick={() => void routeRunQuery.refetch()} disabled={routeRunQuery.isFetching}>
          Refresh route
        </Button>
      </SurfacePanel>
    );
  }

  return (
    <Box
      data-testid="driver-route-run-page"
      sx={{
        minHeight: '100dvh',
        width: '100%',
        maxWidth: '100vw',
        px: { xs: 1.1, sm: 2 },
        pt: { xs: 'max(10px, env(safe-area-inset-top))', sm: 2 },
        pb: { xs: 'max(10px, env(safe-area-inset-bottom))', sm: 2 },
        bgcolor: 'background.default',
        position: 'relative',
        overflowX: 'hidden',
      }}
    >
      <Stack spacing={1.05} sx={{ position: 'relative', zIndex: 1, maxWidth: 460, mx: 'auto', minWidth: 0 }}>
        <SurfacePanel
          variant="command"
          padding={1.15}
          sx={{
            bgcolor: 'background.paper',
            color: 'text.primary',
            borderTop: '2px solid', borderTopColor: 'primary.main',
          }}
        >
          <Stack spacing={0.95}>
            <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
              <Box sx={{ minWidth: 0 }}>
                <Typography variant="caption" color="text.secondary" title={routeRun.id} sx={{ overflowWrap: 'anywhere' }}>
                  {routeHeading(routeRun.id, routeRun.routeData)}
                </Typography>
                <Typography variant="subtitle1" component="h1" sx={{ fontWeight: 800, lineHeight: 1.15 }}>
                  {nextStop
                    ? `Stop ${nextStop.stopSequence} of ${orderedStops.length}`
                    : noNextStopTitle}
                </Typography>
              </Box>
              <Stack direction="row" spacing={0.5} sx={{ flex: '0 0 auto' }}>
                <IconButton
                  aria-label="Open stop details"
                  onClick={() => setDetailsDrawerOpen(true)}
                  sx={driverIconButtonSx}
                >
                  <ListAlt />
                </IconButton>
                <IconButton
                  aria-label="Open dispatch messages"
                  onClick={() => setMessageDrawerOpen(true)}
                  sx={driverIconButtonSx}
                >
                  <Badge badgeContent={unreadCount} color="warning">
                    <Chat />
                  </Badge>
                </IconButton>
              </Stack>
            </Stack>
            <Box>
              <Stack direction="row" justifyContent="space-between" sx={{ mb: 0.45 }}>
                <Typography variant="caption" color="text.secondary">
                  {completedStops}/{orderedStops.length} {terminalRoute && routeStatus === 'completed' ? 'complete' : 'recorded'}
                </Typography>
                <StatusPill label={readableStatus(routeRun.status)} tone={statusTone(routeRun.status)} />
              </Stack>
              <LinearProgress
                aria-label="Route stop completion"
                aria-valuetext={`${completedStops} of ${orderedStops.length} stops recorded`}
                variant="determinate"
                value={progress}
                sx={{
                  height: 7,
                  borderRadius: 999,
                  bgcolor: 'action.hover',
                  '& .MuiLinearProgress-bar': { bgcolor: 'primary.main' },
                }}
              />
            </Box>

            {nextStop ? (
              <Stack spacing={0.75}>
                <Typography variant="h5" sx={{ lineHeight: 1.1, overflowWrap: 'anywhere' }}>
                  {nextStop.presentation?.customerName || 'Customer pending'}
                </Typography>
                <Stack direction="row" spacing={0.75} alignItems="flex-start">
                  <Place fontSize="small" sx={{ mt: 0.1, color: 'primary.main' }} />
                  <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                    {nextStop.presentation?.address || 'Address pending'}
                  </Typography>
                </Stack>
                {nextStop.presentation?.instructions ? (
                  <Box
                    component="details"
                    key={`${id}:${nextStop.id}`}
                    onToggle={event => { if (!event.currentTarget.open) setRevealedCode(null); }}
                    sx={{ minWidth: 0 }}
                  >
                    <Box component="summary" sx={{ color: 'primary.main', cursor: 'pointer', py: 0.75 }}>
                      Delivery instructions
                    </Box>
                    <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
                      {nextStop.presentation.instructions}
                    </Typography>
                  </Box>
                ) : null}
                {nextStop.presentation?.access ? (
                  <Alert
                    severity={nextStop.presentation.access.codeRequired ? 'warning' : 'info'}
                    icon={<VpnKey />}
                    sx={{ '& .MuiAlert-message': { minWidth: 0, flex: 1, overflowWrap: 'anywhere' } }}
                  >
                    <Typography variant="subtitle2">
                      {nextStop.presentation.access.codeRequired
                        ? 'Access code required'
                        : 'Site access'}
                    </Typography>
                    {currentAccessCode ? (
                      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={0.5}>
                        <Typography
                          variant="h6"
                          sx={{ fontFamily: 'monospace', letterSpacing: showAccessCode ? '0.12em' : '0.25em' }}
                        >
                          {showAccessCode ? currentAccessCode : '•'.repeat(Math.max(4, currentAccessCode.length))}
                        </Typography>
                        <Button
                          color="inherit"
                          size="small"
                          startIcon={showAccessCode ? <VisibilityOff /> : <Visibility />}
                          onClick={() => setRevealedCode(showAccessCode
                            ? null : { routeId: id, stopId: nextStop.id, code: currentAccessCode })}
                          sx={{ minHeight: 44 }}
                        >
                          {showAccessCode ? 'Hide' : 'Reveal'}
                        </Button>
                      </Stack>
                    ) : null}
                    {nextStop.presentation.access.gateInstructions ? (
                      <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
                        {nextStop.presentation.access.gateInstructions}
                      </Typography>
                    ) : null}
                    {nextStop.presentation.access.notes ? (
                      <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
                        {nextStop.presentation.access.notes}
                      </Typography>
                    ) : null}
                  </Alert>
                ) : null}
                {vehicleOperatingRules.length ? (
                  <Alert severity={vehicleOperatingRules.some((rule) => rule.severity === 'hard') ? 'warning' : 'info'}>
                    <Typography variant="subtitle2">Vehicle operating rules</Typography>
                    {vehicleOperatingRules.map((rule) => (
                      <Typography key={rule.id} variant="body2">
                        {rule.label}: {rule.instruction}
                      </Typography>
                    ))}
                  </Alert>
                ) : null}
                <Stack direction="row" spacing={0.75}>
                  <Button
                    component="a"
                    variant="outlined"
                    size="small"
                    startIcon={<Navigation />}
                    href={mapUrl || '#'}
                    target="_blank"
                    rel="noreferrer"
                    disabled={!mapUrl}
                    fullWidth
                    sx={driverSecondaryButtonSx}
                  >
                    Open map
                  </Button>
                  <Button
                    variant="outlined"
                    size="small"
                    startIcon={<MyLocation />}
                    onClick={() => void shareLocation()}
                    fullWidth
                    sx={driverSecondaryButtonSx}
                  >
                    Location
                  </Button>
                </Stack>
              </Stack>
            ) : null}
          </Stack>
        </SurfacePanel>

        {error ? <Alert severity="error">{error}</Alert> : null}
        {!signatureStop && checkReceiptButton}
        {!detailsDrawerOpen && !messageDrawerOpen && !signatureStop && syncNotice}
        {notice && !detailsDrawerOpen && !messageDrawerOpen ? (
          <Alert severity="success">{notice}</Alert>
        ) : null}

        <SurfacePanel variant="command" padding={1.35}>
          {renderStep()}
        </SurfacePanel>

        {nextStop && (!started || currentStage !== 'arrive') ? (
          <Stack direction="row" spacing={0.75}>
            <Button
              variant="outlined"
              onClick={() => setDetailsDrawerOpen(true)}
              fullWidth
              sx={driverSecondaryButtonSx}
            >
              Stop details
            </Button>
            <Button
              variant="outlined"
              onClick={() => setMessageDrawerOpen(true)}
              fullWidth
              sx={driverSecondaryButtonSx}
            >
              Message dispatch
            </Button>
          </Stack>
        ) : null}
      </Stack>

      <Drawer
        anchor="bottom"
        open={messageDrawerOpen}
        onClose={() => setMessageDrawerOpen(false)}
        PaperProps={{
          sx: {
            maxHeight: '82dvh',
            borderTopLeftRadius: 8,
            borderTopRightRadius: 8,
            bgcolor: 'background.default',
          },
        }}
      >
        <Stack spacing={1.2} sx={{ p: 1.5, pb: 'max(14px, env(safe-area-inset-bottom))' }}>
          <Stack direction="row" justifyContent="space-between" alignItems="center">
            <Typography variant="h6">Dispatch messages</Typography>
            <IconButton aria-label="Close messages" onClick={() => setMessageDrawerOpen(false)}>
              <Close />
            </IconButton>
          </Stack>
          {syncNotice}
          {error && <Alert severity="error">{error}</Alert>}
          <Stack ref={receiptList} spacing={1} sx={{ overflowY: 'auto', maxHeight: '52dvh', pr: 0.3 }}>
            {messages.map((message) => {
              const fromDriver = String(message.senderRole).toUpperCase() === 'DRIVER';
              return (
                <Box
                  key={message.id}
                  sx={{
                    alignSelf: fromDriver ? 'flex-end' : 'flex-start',
                    maxWidth: '88%',
                    p: 1,
                    borderRadius: 1,
                    bgcolor: fromDriver ? alpha(fleetDesk.accent, 0.22) : 'background.paper',
                    border: '1px solid',
                    borderColor: fromDriver ? alpha(fleetDesk.accent, 0.3) : 'divider',
                  }}
                >
                  <Typography variant="caption" color="text.secondary">
                    {fromDriver ? 'You' : 'Dispatch'} • {formatWhen(message.createdAt)}
                  </Typography>
                  <Typography data-receipt-id={message.id} variant="body2" sx={{ whiteSpace: 'pre-line' }}>
                    {message.body}
                  </Typography>
                </Box>
              );
            })}
            {messages.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                No route messages yet.
              </Typography>
            ) : null}
          </Stack>
          <Stack direction="row" spacing={1}>
            <TextField
              label="Message dispatch"
              value={messageDraft}
              onChange={(event) => setMessageDraft(event.target.value)}
              fullWidth
              multiline
              maxRows={3}
            />
            <Button
              aria-label="Send message"
              variant="contained"
              onClick={() => void sendMessage()}
              disabled={!messageDraft.trim() || createMessageMutation.isPending}
              sx={{ minWidth: 48 }}
            >
              <Send />
            </Button>
          </Stack>
        </Stack>
      </Drawer>

      <Drawer
        anchor="bottom"
        open={detailsDrawerOpen}
        onClose={() => setDetailsDrawerOpen(false)}
        PaperProps={{
          sx: {
            maxHeight: '86dvh',
            borderTopLeftRadius: 8,
            borderTopRightRadius: 8,
            bgcolor: 'background.default',
          },
        }}
      >
        <Stack spacing={1.4} sx={{ p: 1.5, pb: 'max(14px, env(safe-area-inset-bottom))', overflowY: 'auto' }}>
          <Stack direction="row" justifyContent="space-between" alignItems="center">
            <Typography variant="h6">Stop details</Typography>
            <IconButton aria-label="Close stop details" onClick={() => setDetailsDrawerOpen(false)}>
              <Close />
            </IconButton>
          </Stack>

          {syncNotice}
          {error && <Alert severity="error">{error}</Alert>}
          {notice && !syncing ? <Alert severity="success">{notice}</Alert> : null}

          {nextStop ? (
            <SurfacePanel variant="subtle" padding={1.2}>
              <Stack spacing={1}>
                <Typography variant="subtitle2">Driver note</Typography>
                <TextField
                  label="Driver note"
                  value={noteDraft}
                  onChange={(event) => setNoteDraft(event.target.value)}
                  fullWidth
                  multiline
                  minRows={2}
                />
                <Button
                  variant="outlined"
                  onClick={() => void saveNote()}
                  disabled={!noteDraft.trim() || stopMutation.isPending}
                >
                  Save note
                </Button>
              </Stack>
            </SurfacePanel>
          ) : null}

          <SurfacePanel variant="subtle" padding={1.2}>
            <Stack spacing={0.8}>
              <Typography variant="subtitle2">Proof status</Typography>
              <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
                <Chip
                  size="small"
                  color={signatureCaptured ? 'success' : 'default'}
                  label={`Signature ${getRequirementLabel(proofRequirements.signature)}`}
                />
                <Chip
                  size="small"
                  color={bolCaptured || bolSkipped ? 'success' : 'default'}
                  label={`BOL ${getRequirementLabel(proofRequirements.bol)}`}
                />
                <Chip
                  size="small"
                  color={documentsCaptured || documentsSkipped ? 'success' : 'default'}
                  label={`Documents ${getRequirementLabel(proofRequirements.documents)}`}
                />
              </Stack>
              {nextStopProofs.map((proof) => (
                <Typography key={proof.id} variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                  {String(proof.type).toUpperCase() === 'SIGNATURE'
                    ? getSignaturePreview(proof, formatWhen)
                    : `${proof.type} • ${
                        typeof proof.metadata?.originalName === 'string'
                          ? proof.metadata.originalName
                          : proof.uri
                      }`}
                </Typography>
              ))}
            </Stack>
          </SurfacePanel>

          <SurfacePanel variant="subtle" padding={1.2}>
            <Stack spacing={0.8}>
              <Typography variant="subtitle2">Route stops</Typography>
              <Typography variant="caption" sx={{ overflowWrap: 'anywhere' }}>Route ID: {routeRun.id}</Typography>
              {orderedStops.map((stop) => (
                <Stack
                  key={stop.id}
                  direction="row"
                  spacing={1}
                  justifyContent="space-between"
                  sx={{
                    p: 0.8,
                    borderRadius: 1,
                    border: '1px solid',
                    borderColor:
                      stop.id === nextStop?.id
                        ? alpha(fleetDesk.accent, 0.4)
                        : 'divider',
                  }}
                >
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 800 }}>
                      {stop.stopSequence}. {stop.presentation?.customerName || stop.jobId}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" display="block" sx={{ overflowWrap: 'anywhere' }}>
                      {stop.presentation?.address || 'Address pending'}
                    </Typography>
                  </Box>
                  <Chip label={stop.status} size="small" color={statusChipColor(stop.status)} />
                </Stack>
              ))}
            </Stack>
          </SurfacePanel>
        </Stack>
      </Drawer>

      <Dialog
        open={Boolean(signatureStop)}
        onClose={() => setSignatureStop(null)}
        fullWidth
        maxWidth="sm"
        PaperProps={{
          sx: {
            m: { xs: 1.15, sm: 4 },
            width: { xs: 'calc(100% - 18px)', sm: '100%' },
            maxHeight: { xs: 'calc(100dvh - 22px)', sm: 'calc(100% - 64px)' },
            borderRadius: 2,
            bgcolor: 'background.default',
          },
        }}
      >
        <DialogTitle sx={{ px: { xs: 2, sm: 3 }, pt: { xs: 2, sm: 3 }, pb: 1 }}>
          Capture signature
        </DialogTitle>
        <DialogContent sx={{ px: { xs: 2, sm: 3 }, py: 1 }}>
          {syncNotice}
          {error && <Alert severity="error">{error}</Alert>}
          {checkReceiptButton}
          <SignatureCapture busy={stopMutation.isPending} onAccept={(payload) => void saveSignature(payload)} />
        </DialogContent>
        <DialogActions sx={{ px: { xs: 2, sm: 3 }, pb: { xs: 2, sm: 2.4 } }}>
          <Button onClick={() => setSignatureStop(null)} sx={{ minHeight: 44 }}>
            Cancel
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
