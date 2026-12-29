import { useId, useMemo, useState, type ReactNode } from 'react';
import { Link as RouterLink } from '../router';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  Divider,
  FormControl,
  IconButton,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import {
  CalendarMonthOutlined,
  CloseOutlined,
  DownloadOutlined,
  FmdGoodOutlined,
  GpsFixedOutlined,
  IosShareOutlined,
  MapOutlined,
  OpenInFullOutlined,
  RefreshOutlined,
  ScheduleOutlined,
} from '@mui/icons-material';
import { StatusPill } from '../components/StatusPill';
import LoadingState from '../components/ui/LoadingState';
import {
  useDispatchBoardQuery,
  useRouteRunDetailQuery,
} from '../features/dispatch/api/routeRunsApi';
import {
  isValidSignatureProofMetadata,
  parseSignatureStrokes,
  selectValidSignatureArtifact,
  type SignaturePoint,
} from '../features/dispatch/signatureProof';
import LiveRouteMapPanel from '../components/maps/LiveRouteMapPanel';
import { useDriversQuery, useVehiclesQuery } from '../services/fleetApi';
import { trovanColors } from '../theme/designTokens';
import { isAccessDeniedError } from '../services/apiClient';
import { useCurrentOrganizationQuery } from '../services/organizationsApi';
import { buildPodRows, formatDateParts, resolvePodTimezone, serializePodCsvCell } from './podPresentation';

function FilterSelect({
  label,
  value,
  options,
  onChange,
  minWidth = 176,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  minWidth?: number;
}) {
  const labelId = useId();
  return (
    <FormControl size="small" sx={{ minWidth }}>
      <InputLabel id={labelId}>{label}</InputLabel>
      <Select labelId={labelId} label={label} value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <MenuItem key={option} value={option}>{option}</MenuItem>
        ))}
      </Select>
    </FormControl>
  );
}

function SignatureBox({ strokes }: { strokes: SignaturePoint[][] | null }) {
  return (
    <Box
      sx={{
        height: 92,
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: '9px',
        display: 'flex',
        alignItems: 'center',
        px: 2,
        overflow: 'hidden',
        background:
          'linear-gradient(135deg, rgba(255,255,255,0.035), rgba(255,255,255,0.005))',
      }}
    >
      {strokes ? (
        <Box
          component="svg"
          role="img"
          aria-label="Captured signature"
          viewBox="0 0 600 220"
          preserveAspectRatio="xMidYMid meet"
          sx={{ width: '100%', height: '100%', color: 'text.primary' }}
        >
          {strokes.map((stroke, index) => (
            <polyline
              key={index}
              points={stroke.map((point) => `${point.x * 600},${point.y * 220}`).join(' ')}
              fill="none"
              stroke="currentColor"
              strokeWidth="3.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}
        </Box>
      ) : (
        <Typography variant="body2" color="text.secondary">
          No signature artifact captured.
        </Typography>
      )}
    </Box>
  );
}

function DeliveryPhoto({ uri }: { uri?: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Box
        sx={{
          height: 138,
          borderRadius: '9px',
          border: '1px solid',
          borderColor: 'divider',
          overflow: 'hidden',
          position: 'relative',
          bgcolor: 'background.default',
        }}
      >
        {uri ? (
          <>
            <Box component="img" src={uri} alt="Proof artifact" sx={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            <IconButton
              size="small"
              aria-label="Open proof photo"
              onClick={() => setOpen(true)}
              sx={{
                position: 'absolute',
                right: 8,
                bottom: 8,
                width: 28,
                height: 28,
                bgcolor: alpha(trovanColors.brand.navy950, 0.68),
                color: '#fff',
              }}
            >
              <OpenInFullOutlined sx={{ fontSize: 15 }} />
            </IconButton>
          </>
        ) : (
          <Box sx={{ height: '100%', display: 'grid', placeItems: 'center', px: 2, textAlign: 'center' }}>
            <Typography variant="body2" color="text.secondary">
              No photo artifact captured.
            </Typography>
          </Box>
        )}
      </Box>
      <Dialog open={open} onClose={() => setOpen(false)} maxWidth="md" fullWidth aria-label="Proof photo preview">
        <DialogContent sx={{ p: 1, bgcolor: 'background.default' }}>
          {uri ? (
            <Box
              component="img"
              src={uri}
              alt="Proof artifact enlarged"
              sx={{ width: '100%', maxHeight: '75vh', objectFit: 'contain', display: 'block' }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function ProofDetailSurface({ children, compact, open, onClose }: {
  children: ReactNode;
  compact: boolean;
  open: boolean;
  onClose: () => void;
}) {
  if (compact) return (
    <Dialog fullScreen open={open} onClose={onClose} aria-labelledby="pod-detail-title">
      <DialogTitle id="pod-detail-heading" sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1}>
          <Typography id="pod-detail-title" component="span" variant="h6">Proof details</Typography>
          <Button autoFocus onClick={onClose}>Back to proof queue</Button>
        </Stack>
      </DialogTitle>
      <DialogContent sx={{ '&.MuiDialogContent-root': { p: 0 } }}>{children}</DialogContent>
    </Dialog>
  );
  return (
    <Box component="aside" sx={{ border: '1px solid', borderColor: 'divider', borderRadius: { xs: '13px', xl: '0 13px 13px 0' }, bgcolor: 'background.paper', overflow: 'hidden', minHeight: 0 }}>
      {children}
    </Box>
  );
}

export default function ProofOfDeliveryPage() {
  const theme = useTheme();
  const compactDetails = useMediaQuery(theme.breakpoints.down('md'));
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const boardQuery = useDispatchBoardQuery(autoRefresh ? 30_000 : false, true);
  const driversQuery = useDriversQuery();
  const vehiclesQuery = useVehiclesQuery();
  const organizationQuery = useCurrentOrganizationQuery();
  const board = boardQuery.data;
  const drivers = driversQuery.data ?? [];
  const vehicles = vehiclesQuery.data ?? [];
  const timezone = resolvePodTimezone(organizationQuery.data?.serviceTimezone);
  const rows = useMemo(
    () => buildPodRows(board?.routeRuns ?? [], board?.routeRunStops ?? [], drivers, vehicles, timezone.timeZone),
    [board?.routeRuns, board?.routeRunStops, drivers, vehicles, timezone.timeZone],
  );
  const [statusFilter, setStatusFilter] = useState('All');
  const [driverFilter, setDriverFilter] = useState('All Drivers');
  const [customerFilter, setCustomerFilter] = useState('All Customers');
  const [routeFilter, setRouteFilter] = useState('All Routes');
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectProof = (id: string) => {
    setSelectedId(id);
    setMobileDetailsOpen(true);
  };
  const clearSelection = () => {
    setMobileDetailsOpen(false);
    setSelectedId(null);
  };
  const filteredRows = useMemo(() => rows.filter((row) => {
    if (statusFilter !== 'All' && row.status !== statusFilter) return false;
    if (driverFilter !== 'All Drivers' && row.driverName !== driverFilter) return false;
    if (customerFilter !== 'All Customers' && row.customerName !== customerFilter) return false;
    if (routeFilter !== 'All Routes' && row.routeLabel !== routeFilter) return false;
    return true;
  }), [customerFilter, driverFilter, routeFilter, rows, statusFilter]);
  const selected = selectedId ? filteredRows.find((row) => row.id === selectedId) || null : null;
  const detailQuery = useRouteRunDetailQuery(selected?.stop.routeId || '');
  const detailStop = detailQuery.data?.stops.find((stop) => stop.id === selected?.stop.id);
  const proofArtifacts = (detailQuery.data?.proofArtifacts ?? []).filter((artifact) =>
    artifact.routeRunStopId === selected?.stop.id,
  );
  const signatureProofId = detailStop
    ? detailStop.proofStatus?.signatureProofId
    : selected?.stop.proofStatus?.signatureProofId;
  const signatureArtifact = selectValidSignatureArtifact(proofArtifacts, signatureProofId);
  const signatureStrokes = parseSignatureStrokes(signatureArtifact?.metadata?.strokes);
  const photoArtifact = proofArtifacts.find((artifact) =>
    ['PHOTO', 'IMAGE', 'DOCUMENT', 'BOL'].includes(String(artifact.type).toUpperCase()),
  );
  const evidenceArtifact = proofArtifacts
    .filter((artifact) => artifact.type.toUpperCase() !== 'SIGNATURE' ||
      isValidSignatureProofMetadata(artifact.metadata))
    .slice()
    .sort((left, right) => {
      const leftAt = typeof left.metadata?.capturedAt === 'string' ? left.metadata.capturedAt : left.createdAt;
      const rightAt = typeof right.metadata?.capturedAt === 'string' ? right.metadata.capturedAt : right.createdAt;
      return String(rightAt || '').localeCompare(String(leftAt || ''));
    })[0];
  const evidenceCapturedAt = typeof evidenceArtifact?.metadata?.capturedAt === 'string'
    ? evidenceArtifact.metadata.capturedAt
    : evidenceArtifact?.createdAt;
  const evidenceDateParts = formatDateParts(evidenceCapturedAt, timezone.timeZone);
  const signerName = typeof signatureArtifact?.metadata?.signerName === 'string' && signatureArtifact.metadata.signerName.trim()
    ? signatureArtifact.metadata.signerName.trim()
    : 'Unknown';
  const signerTitle = typeof signatureArtifact?.metadata?.signerTitle === 'string' && signatureArtifact.metadata.signerTitle.trim()
    ? signatureArtifact.metadata.signerTitle.trim()
    : 'Unknown';
  const stopLocation = selected?.stop.presentation?.location;
  const statusOptions = ['All', 'Evidence complete', 'Evidence incomplete', 'Evidence pending', 'Evidence missing', 'Not required', 'Unknown'];
  const driverOptions = ['All Drivers', ...Array.from(new Set(rows.map((row) => row.driverName))).sort()];
  const customerOptions = ['All Customers', ...Array.from(new Set(rows.map((row) => row.customerName))).sort()];
  const routeOptions = ['All Routes', ...Array.from(new Set(rows.map((row) => row.routeLabel))).sort()];
  const sources = [
    { label: 'Proof queue', query: boardQuery },
    { label: 'Drivers', query: driversQuery },
    { label: 'Vehicles', query: vehiclesQuery },
  ];
  const failedSources = sources.filter(({ query }) => query.isError);
  const accessDenied = sources.some(({ query }) => isAccessDeniedError(query.error))
    || Boolean(selected && isAccessDeniedError(detailQuery.error));
  const refreshing = sources.some(({ query }) => query.isFetching) || Boolean(selected && detailQuery.isFetching);

  const handleRefresh = async () => {
    setRefreshError(null);
    setNotice(null);
    const results = await Promise.all([
      boardQuery.refetch(), driversQuery.refetch(), vehiclesQuery.refetch(), organizationQuery.refetch(),
      ...(selected ? [detailQuery.refetch()] : []),
    ]);
    if (results.some((result) => result.error)) {
      setRefreshError('Proof refresh incomplete. One or more sources could not be loaded; retry before relying on these results.');
      return;
    }
    setNotice('POD records refreshed.');
  };

  const handleExport = () => {
    if (accessDenied || failedSources.length || refreshing) return;
    const headers = ['POD ID', 'Evidence status', 'Operational time', 'Customer', 'Driver', 'Route', 'Stop', 'Job'];
    const csv = [
      headers.map(serializePodCsvCell).join(','),
      ...filteredRows.map((row) =>
        [
          row.id,
          row.status,
          row.operationalAt,
          row.customerName,
          row.driverName,
          row.routeLabel,
          row.stopNumber,
          row.jobLabel,
        ].map(serializePodCsvCell).join(','),
      ),
    ].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'trovan-pod-records.csv';
    anchor.click();
    URL.revokeObjectURL(url);
    setNotice(`${filteredRows.length} POD record${filteredRows.length === 1 ? '' : 's'} exported.`);
  };

  if (boardQuery.isLoading || driversQuery.isLoading || vehiclesQuery.isLoading) {
    return <LoadingState label="Loading proof of delivery..." minHeight="50vh" />;
  }

  if (accessDenied || failedSources.some(({ query }) => !query.data)) {
    return (
      <Stack spacing={2}>
        <Typography variant="h5" component="h2">Proof records unavailable</Typography>
        <Alert severity="error">
          The proof workspace could not be loaded. This does not mean there are no proof records.
          {failedSources.length ? ` Affected sources: ${failedSources.map(({ label }) => label).join(', ')}.` : ''}
        </Alert>
        <Button disabled={refreshing} onClick={() => void handleRefresh()}>Retry proof data</Button>
      </Stack>
    );
  }

  return (
    <Box
      data-testid="proof-of-delivery-page"
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: '1fr', xl: 'minmax(0, 1fr) 420px' },
        gap: 2,
        alignItems: 'stretch',
        minHeight: { xl: 'calc(100vh - 106px)' },
      }}
    >
      <Box sx={{ minWidth: 0 }}>
        {notice && !failedSources.length && !refreshError && !(selected && detailQuery.isError) ? (
          <Alert severity="success" onClose={() => setNotice(null)} sx={{ mb: 1.2 }}>
            {notice}
          </Alert>
        ) : null}
        {timezone.fallback ? (
          <Alert severity="info" sx={{ mb: 1.2 }}>
            Times are shown in UTC because a valid organization service timezone is unavailable.
          </Alert>
        ) : null}
        {failedSources.length || refreshError ? (
          <Alert severity="warning" sx={{ mb: 1.2 }} action={<Button disabled={refreshing} onClick={() => void handleRefresh()}>Retry proof data</Button>}>
            {refreshError || 'Proof refresh incomplete. Showing previously loaded records; values may not be current.'}
            {failedSources.map(({ label, query }) => (
              <Typography key={label} variant="body2">{label}: last loaded {query.dataUpdatedAt ? new Date(query.dataUpdatedAt).toLocaleString() : 'unavailable'}.</Typography>
            ))}
          </Alert>
        ) : null}
        <Box
          sx={{
            mb: 1.5,
            p: 2,
            border: '1px solid',
            borderColor: 'divider',
            borderRadius: '13px 0 0 0',
            bgcolor: 'background.paper',
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(3, minmax(0, 1fr))' },
            gap: 1.25,
          }}
        >
          <FilterSelect label="Status" value={statusFilter} options={statusOptions} onChange={setStatusFilter} />
          <FilterSelect label="Driver" value={driverFilter} options={driverOptions} onChange={setDriverFilter} />
          <FilterSelect label="Customer" value={customerFilter} options={customerOptions} onChange={setCustomerFilter} />
          <FilterSelect label="Route" value={routeFilter} options={routeOptions} onChange={setRouteFilter} />
          <Stack direction="row" spacing={1.25} sx={{ alignSelf: 'end', justifySelf: 'end' }}>
            <Button variant="outlined" startIcon={<DownloadOutlined />} onClick={handleExport} disabled={Boolean(failedSources.length) || refreshing}>
              Export
            </Button>
            <Button
              variant="outlined"
              onClick={() => {
                setStatusFilter('All');
                setDriverFilter('All Drivers');
                setCustomerFilter('All Customers');
                setRouteFilter('All Routes');
                setNotice('POD filters reset.');
              }}
            >
              Reset
            </Button>
          </Stack>
        </Box>

        <Box
          sx={{
            border: '1px solid',
            borderColor: 'divider',
            borderRight: { xl: 0 },
            borderRadius: { xs: '13px', xl: '13px 0 0 13px' },
            bgcolor: 'background.paper',
            overflow: 'hidden',
          }}
        >
          <Stack
            direction="row"
            alignItems="center"
            justifyContent="space-between"
            sx={{ px: 1.6, py: 1.35, borderBottom: '1px solid', borderColor: 'divider' }}
          >
            <Typography variant="body2" color="text.secondary">
              {filteredRows.length ? `1 - ${filteredRows.length} of ${rows.length}` : `0 of ${rows.length}`} proof records
            </Typography>
            <Stack direction="row" alignItems="center" spacing={1.2}>
              <Stack direction="row" spacing={0.3} alignItems="center">
                <Typography component="label" htmlFor="pod-auto-refresh" variant="caption" color="text.secondary" fontWeight={800}>Auto refresh</Typography>
                <Switch
                  id="pod-auto-refresh"
                  size="small"
                  checked={autoRefresh}
                  onChange={(_, checked) => {
                    setAutoRefresh(checked);
                    setNotice(`POD auto refresh ${checked ? 'enabled' : 'paused'}.`);
                  }}
                  inputProps={{ 'aria-label': 'Auto refresh proof records' }}
                />
              </Stack>
              <Divider flexItem orientation="vertical" />
              <IconButton size="small" aria-label="Refresh POD records" disabled={refreshing} onClick={() => void handleRefresh()}><RefreshOutlined fontSize="small" /></IconButton>
            </Stack>
          </Stack>

          <TableContainer sx={{ maxHeight: 'calc(100vh - 250px)' }}>
            <Table stickyHeader size="small" aria-label="Proof of delivery queue">
              <TableHead>
                <TableRow>
                  <TableCell>Status</TableCell>
                  <TableCell>Stop time</TableCell>
                  <TableCell>Customer</TableCell>
                  <TableCell>Driver</TableCell>
                  <TableCell>Route</TableCell>
                  <TableCell>Stop</TableCell>
                  <TableCell>Job</TableCell>
                  <TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {filteredRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8}>
                      <Stack spacing={0.75} sx={{ py: 3, textAlign: 'center' }}>
                        <Typography variant="subtitle1">No proof records found</Typography>
                        <Typography variant="body2" color="text.secondary">
                          {rows.length
                            ? 'No loaded proof records match the current filters.'
                            : 'The loaded route data does not contain any proof records.'}
                        </Typography>
                      </Stack>
                    </TableCell>
                  </TableRow>
                ) : null}
                {filteredRows.map((row) => {
                  const selectedRow = selected?.id === row.id;
                  return (
                    <TableRow
                      key={row.id}
                      hover
                      selected={selectedRow}
                      tabIndex={0}
                      aria-label={`Select proof record ${row.id}`}
                      onClick={() => selectProof(row.id)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          selectProof(row.id);
                        }
                      }}
                      sx={{
                        cursor: 'pointer',
                        '&.Mui-selected td, &.Mui-selected:hover td': {
                          bgcolor: alpha(trovanColors.copper[500], 0.12),
                        },
                      }}
                    >
                      <TableCell><StatusPill label={row.status} tone={row.tone} /></TableCell>
                      <TableCell>
                        <Typography variant="body2">{row.operationalDate}</Typography>
                        <Typography variant="caption" color="text.secondary">{row.operationalTime}</Typography>
                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{row.timestampLabel}</Typography>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2" fontWeight={700}>{row.customerName}</Typography>
                        <Typography variant="caption" color="text.secondary">{row.customerLocation}</Typography>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2">{row.driverName}</Typography>
                        <Typography variant="caption" color="text.secondary">{row.driverMeta}</Typography>
                      </TableCell>
                      <TableCell sx={{ color: 'text.primary', fontWeight: 600 }}>{row.routeLabel}</TableCell>
                      <TableCell>{row.stopNumber}</TableCell>
                      <TableCell sx={{ color: 'text.primary', fontWeight: 600 }}>{row.jobLabel}</TableCell>
                      <TableCell align="right">›</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>

          <Stack direction="row" justifyContent="flex-end" alignItems="center" sx={{ px: 1.6, py: 1.4, borderTop: '1px solid', borderColor: 'divider' }}>
            <Typography variant="caption" color="text.secondary">All matching proof records are shown.</Typography>
          </Stack>
        </Box>
      </Box>

      <ProofDetailSurface compact={compactDetails} open={mobileDetailsOpen && Boolean(selected)} onClose={() => setMobileDetailsOpen(false)}>
        {selected && detailQuery.isLoading ? (
          <LoadingState label="Loading selected proof details..." />
        ) : selected && detailQuery.isError ? (
          <Stack spacing={1.5} sx={{ p: 2 }}>
            <Alert severity="error">Selected proof details could not be loaded. Missing artifacts cannot be determined from this failed request.</Alert>
            <Button disabled={detailQuery.isFetching} onClick={() => void detailQuery.refetch()}>Retry proof details</Button>
            <Button onClick={clearSelection}>Clear POD selection</Button>
          </Stack>
        ) : selected ? (
          <>
            <Stack direction="row" justifyContent="space-between" alignItems="flex-start" sx={{ p: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
              <Box>
                <Stack direction="row" spacing={1} alignItems="center">
                  <Typography variant="h3">{selected.id.replace(/-stop-.*/, '').replace('route-', 'POD-')}</Typography>
                  <StatusPill label={selected.status} tone={selected.tone} />
                </Stack>
                <Typography variant="caption" sx={{ color: 'text.primary', fontWeight: 600 }}>
                  Job {selected.jobLabel} • Customer {selected.customerName} • Route {selected.routeLabel}
                </Typography>
              </Box>
              <Stack direction="row" spacing={0.5}>
                <IconButton
                  size="small"
                  aria-label={`Open route run ${selected.routeLabel}`}
                  component={RouterLink}
                  to={`/route-runs/${selected.stop.routeId}`}
                >
                  <IosShareOutlined fontSize="small" />
                </IconButton>
                <IconButton size="small" aria-label="Clear POD selection" onClick={() => { clearSelection(); setNotice('POD selection cleared.'); }}><CloseOutlined fontSize="small" /></IconButton>
              </Stack>
            </Stack>

            <Box sx={{ p: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
              <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1.45fr', gap: 1.4 }}>
                <Box>
                  <Typography variant="caption" color="text.secondary" fontWeight={800}>Delivery Photo</Typography>
                  <DeliveryPhoto uri={photoArtifact?.uri} />
                </Box>
                <Box>
                  <Typography variant="caption" color="text.secondary" fontWeight={800}>Signature</Typography>
                  <SignatureBox strokes={signatureStrokes} />
                  <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1, mt: 1.5 }}>
                    <Box>
                      <Typography variant="caption" color="text.secondary">Recipient Name</Typography>
                      <Typography variant="body2" fontWeight={700}>{signerName}</Typography>
                    </Box>
                    <Box>
                      <Typography variant="caption" color="text.secondary">Title</Typography>
                      <Typography variant="body2" fontWeight={700}>{signerTitle}</Typography>
                    </Box>
                  </Box>
                </Box>
              </Box>
            </Box>

            <Box sx={{ p: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
              <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.25 }}>
                {[
                  [ScheduleOutlined, 'Evidence captured', evidenceCapturedAt ? `${evidenceDateParts.date} ${evidenceDateParts.time}` : 'Unknown'],
                  [ScheduleOutlined, selected.timestampLabel, `${selected.operationalDate} ${selected.operationalTime}`],
                  [FmdGoodOutlined, 'Stop location', selected.stop.presentation?.address || 'Unknown'],
                  [CalendarMonthOutlined, 'Driver', `${selected.driverName} (${selected.driverMeta})`],
                  [
                    GpsFixedOutlined,
                    'Stop GPS coordinates',
                    stopLocation
                      ? `${stopLocation.latitude.toFixed(5)}, ${stopLocation.longitude.toFixed(5)}`
                      : 'Unknown',
                  ],
                  [MapOutlined, 'Route', selected.routeLabel],
                  [ScheduleOutlined, 'Evidence status', selected.status],
                  [MapOutlined, 'Stop', `${selected.stopNumber} of ${Math.max(filteredRows.length, selected.stopNumber)}`],
                  [GpsFixedOutlined, 'Evidence accuracy', 'Unknown'],
                ].map(([Icon, label, value]) => {
                  const DetailIcon = Icon as typeof ScheduleOutlined;
                  return (
                    <Stack key={String(label)} direction="row" spacing={1} alignItems="flex-start">
                      <DetailIcon sx={{ color: 'text.secondary', fontSize: 18, mt: 0.25 }} />
                      <Box>
                        <Typography variant="caption" color="text.secondary">{String(label)}</Typography>
                        <Typography variant="body2" fontWeight={700}>{String(value)}</Typography>
                      </Box>
                    </Stack>
                  );
                })}
              </Box>
            </Box>

            <Box
              sx={{
                m: 2,
                height: 142,
                borderRadius: '9px',
                overflow: 'hidden',
                border: '1px solid',
                borderColor: 'divider',
              }}
            >
              <LiveRouteMapPanel
                routeRuns={board?.routeRuns.filter((route) => route.id === selected.stop.routeId) ?? []}
                routeRunStops={board?.routeRunStops.filter((stop) => stop.routeId === selected.stop.routeId) ?? []}
                vehicles={vehiclesQuery.data ?? []}
                drivers={driversQuery.data ?? []}
                height={142}
                selectedRouteId={selected.stop.routeId}
                showLegend={false}
                emptyTitle="No POD location geometry"
                emptyBody="This stop does not include geocoded location data yet."
              />
            </Box>

            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', borderTop: '1px solid', borderColor: 'divider' }}>
              <Box sx={{ p: 2, borderRight: '1px solid', borderColor: 'divider' }}>
                <Typography variant="subtitle2" sx={{ mb: 1 }}>Notes</Typography>
                <Typography variant="body2">{selected.stop.notes || selected.stop.presentation?.instructions || 'No notes captured.'}</Typography>
              </Box>
              <Box sx={{ p: 2 }}>
                <Typography variant="subtitle2" sx={{ mb: 1 }}>Attachments ({proofArtifacts.length})</Typography>
                {proofArtifacts.length ? proofArtifacts.map((artifact) => (
                  <Stack key={artifact.id} direction="row" spacing={1} alignItems="center" sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.2, p: 1, mb: 1 }}>
                    <DownloadOutlined fontSize="small" />
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant="body2" fontWeight={800} noWrap>{artifact.type}</Typography>
                      <Typography variant="caption" color="text.secondary">{artifact.createdAt ? new Date(artifact.createdAt).toLocaleString() : artifact.id}</Typography>
                    </Box>
                    <IconButton
                      size="small"
                      aria-label={`Open ${artifact.type} artifact`}
                      component={artifact.uri ? 'a' : 'button'}
                      href={artifact.uri || undefined}
                      target={artifact.uri ? '_blank' : undefined}
                      rel={artifact.uri ? 'noreferrer' : undefined}
                      onClick={!artifact.uri ? () => setNotice('This proof artifact does not include a downloadable URI.') : undefined}
                    >
                      <DownloadOutlined fontSize="small" />
                    </IconButton>
                  </Stack>
                )) : (
                  <Typography variant="body2" color="text.secondary">No proof artifacts captured.</Typography>
                )}
              </Box>
            </Box>

            <Box sx={{ p: 2, borderTop: '1px solid', borderColor: 'divider' }}>
              <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
                <Typography variant="subtitle2">Validation Status</Typography>
                <StatusPill label={selected.validation} tone={selected.validation === 'Required evidence complete' ? 'success' : selected.tone} />
              </Stack>
              <Typography variant="body2" color="text.secondary">
                {selected.validation === 'Required evidence complete'
                  ? 'Required proof artifacts are complete for this stop.'
                  : selected.validation === 'No proof required'
                    ? 'This stop does not require proof artifacts.'
                    : 'Review the captured artifacts and stop timeline before accepting this proof.'}
              </Typography>
            </Box>
          </>
        ) : <Stack spacing={0.75} sx={{ p: 2 }}><Typography variant="subtitle1">No proof record selected</Typography><Typography variant="body2" color="text.secondary">Select a row to review its evidence and route context.</Typography></Stack>}
      </ProofDetailSurface>
    </Box>
  );
}
