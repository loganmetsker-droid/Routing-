import { useEffect, useMemo, useRef, useState } from 'react';
import { isAccessDeniedError } from '../services/apiClient';
import {
  LocalShippingOutlined,
  MailOutlineOutlined,
  PersonOutlineOutlined,
  PhoneOutlined,
  SearchOutlined,
  ShieldOutlined,
  StarOutlined,
  WarningAmberOutlined,
} from '@mui/icons-material';
import {
  Alert,
  Avatar,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import LoadingState from '../components/ui/LoadingState';
import type { DriverRecord } from '../services/api.types';
import {
  useCreateDriverMutation,
  useDriversQuery,
  useUpdateDriverMutation,
  useVehiclesQuery,
} from '../services/fleetApi';
import { trovanColors } from '../theme/designTokens';

type FilterKey = 'all' | 'active' | 'assignedVehicle' | 'offShift' | 'issue';

const emptyForm = {
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  licenseNumber: '',
  licenseType: 'CLASS_C',
  certifications: '',
  assignedVehicleId: '',
  notes: '',
  status: 'ACTIVE',
};

function Panel({ children, sx }: { children: React.ReactNode; sx?: object }) {
  return (
    <Box
      sx={{
        bgcolor: 'background.paper',
        color: 'text.primary',
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: '13px',
        boxShadow: '0 8px 24px rgba(16,24,40,.07)',
        overflow: 'hidden',
        ...sx,
      }}
    >
      {children}
    </Box>
  );
}

function DriverMetric({
  icon,
  label,
  value,
  footer,
  tone = trovanColors.copper[500],
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  footer: string;
  tone?: string;
}) {
  return (
    <Panel sx={{ minHeight: 104, p: 1.55 }}>
      <Stack direction="row" spacing={1.25} alignItems="center">
        <Box sx={{ width: 42, height: 42, borderRadius: '50%', display: 'grid', placeItems: 'center', color: tone, bgcolor: alpha(tone, 0.12) }}>
          {icon}
        </Box>
        <Box>
          <Typography sx={{ fontSize: 12, fontWeight: 600, color: 'text.secondary' }}>{label}</Typography>
          <Typography sx={{ mt: 0.25, fontSize: 23, fontWeight: 600, letterSpacing: '-0.04em' }}>{value}</Typography>
        </Box>
      </Stack>
      <Typography sx={{ mt: 1.35, fontSize: 12, color: 'text.secondary', fontWeight: 600 }}>
        {footer}
      </Typography>
    </Panel>
  );
}

function driverReadinessScore(driver: DriverRecord) {
  const checks = [
    Boolean(driver.firstName && driver.lastName),
    Boolean(driver.phone),
    Boolean(driver.email),
    Boolean(driver.licenseNumber),
    String(driver.status || '').toUpperCase() === 'ACTIVE',
  ];
  return Math.round((checks.filter(Boolean).length / checks.length) * 100);
}

function parseCertifications(value: string) {
  return Array.from(
    new Set(
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

function rosterStatusLabel(driver: DriverRecord) {
  const status = String(driver.status || '').toUpperCase();
  if (status === 'OFF_DUTY' || status === 'INACTIVE') return 'Off Shift';
  if (!driver.phone || !driver.licenseNumber) return 'Compliance';
  return 'Active';
}

function statusColor(label: string) {
  if (label === 'Active') return 'success';
  if (label === 'Compliance') return 'warning';
  if (label === 'Off Shift') return 'default';
  return 'default';
}

function DriverDetailSurface({ children, compact, open, onClose }: {
  children: React.ReactNode;
  compact: boolean;
  open: boolean;
  onClose: () => void;
}) {
  if (!compact) return <Panel sx={{ minHeight: 800, p: 2 }}>{children}</Panel>;
  return (
    <Dialog fullScreen open={open} onClose={onClose} aria-labelledby="driver-detail-title">
      <DialogTitle id="driver-detail-heading" sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1}>
          <Typography id="driver-detail-title" component="span" variant="h6">Driver details</Typography>
          <Button autoFocus onClick={onClose}>Back to drivers</Button>
        </Stack>
      </DialogTitle>
      <DialogContent sx={{ '&.MuiDialogContent-root': { p: 2 } }}>{children}</DialogContent>
    </Dialog>
  );
}

export default function DriversPage() {
  const theme = useTheme();
  const compactDetails = useMediaQuery(theme.breakpoints.down('md'));
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const driversQuery = useDriversQuery();
  const vehiclesQuery = useVehiclesQuery();
  const createDriverMutation = useCreateDriverMutation();
  const updateDriverMutation = useUpdateDriverMutation();
  const drivers = driversQuery.data ?? [];
  const vehicles = vehiclesQuery.data ?? [];
  const loading = driversQuery.isLoading || vehiclesQuery.isLoading;
  const [filter, setFilter] = useState<FilterKey>('all');
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [selectedDriverId, setSelectedDriverId] = useState<string>('');
  const selectDriver = (driverId: string) => {
    setSelectedDriverId(driverId);
    setMobileDetailsOpen(true);
  };
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingDriver, setEditingDriver] = useState<DriverRecord | null>(null);
  const [formData, setFormData] = useState(emptyForm);
  const saveInFlight = useRef(false);
  const saveErrorRef = useRef<HTMLDivElement>(null);
  const saving = createDriverMutation.isPending || updateDriverMutation.isPending;
  useEffect(() => {
    if (saveError) saveErrorRef.current?.focus();
  }, [saveError]);
  const closeDialog = () => {
    if (!saveInFlight.current) setDialogOpen(false);
  };

  const selectedDriver = useMemo(
    () => drivers.find((driver) => driver.id === selectedDriverId) || drivers[0] || null,
    [drivers, selectedDriverId],
  );

  const visibleDrivers = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase();
    return drivers.filter((driver) => {
      const status = String(driver.status || '').toUpperCase();
      const hasVehicle = Boolean(driver.assignedVehicleId);
      const hasIssue = !driver.licenseNumber || !driver.phone;
      const matchesSearch = !normalizedSearch || [
        driver.firstName,
        driver.lastName,
        driver.email,
        driver.phone,
        driver.licenseNumber,
        driver.assignedVehicleId,
        ...(driver.certifications || []),
      ].join(' ').toLowerCase().includes(normalizedSearch);
      if (!matchesSearch) return false;
      switch (filter) {
        case 'active':
          return status === 'ACTIVE';
        case 'assignedVehicle':
          return status === 'ACTIVE' && hasVehicle;
        case 'offShift':
          return ['OFF_DUTY', 'INACTIVE'].includes(status);
        case 'issue':
          return hasIssue;
        default:
          return true;
      }
    });
  }, [drivers, filter, search]);

  const openCreate = () => {
    setNotice(null);
    setSaveError(null);
    setEditingDriver(null);
    setFormData(emptyForm);
    setDialogOpen(true);
  };

  const openEdit = (driver: DriverRecord) => {
    setNotice(null);
    setSaveError(null);
    setEditingDriver(driver);
    setFormData({
      firstName: driver.firstName || '',
      lastName: driver.lastName || '',
      email: driver.email || '',
      phone: driver.phone || '',
      licenseNumber: driver.licenseNumber || '',
      licenseType: driver.licenseType || 'CLASS_C',
      certifications: (driver.certifications || []).join(', '),
      assignedVehicleId: driver.assignedVehicleId || '',
      notes: driver.notes || '',
      status: driver.status || 'ACTIVE',
    });
    setDialogOpen(true);
  };

  const handleSubmit = async () => {
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    setSaveError(null);
    const { certifications, ...driverFields } = formData;
    const payload = {
      ...driverFields,
      certifications: parseCertifications(certifications),
    };
    try {
      if (editingDriver) {
        await updateDriverMutation.mutateAsync({ id: editingDriver.id, updates: payload });
      } else {
        await createDriverMutation.mutateAsync(payload);
      }
      setDialogOpen(false);
      setNotice(editingDriver ? 'Driver updated.' : 'Driver added.');
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Unable to save this driver. Check the entered details and try again.');
    } finally {
      saveInFlight.current = false;
    }
  };

  if (loading) {
    return <LoadingState label="Loading drivers..." minHeight="50vh" />;
  }

  if (isAccessDeniedError(driversQuery.error) || isAccessDeniedError(vehiclesQuery.error) || (driversQuery.isError && !driversQuery.data) || (vehiclesQuery.isError && !vehiclesQuery.data)) {
    return (
      <Stack spacing={1.25} sx={{ maxWidth: 640, py: 4 }}>
        <Alert severity="error">Unable to load the driver roster and vehicle assignments. No availability or compliance summary is shown while this data is unavailable.</Alert>
        <Button variant="outlined" onClick={() => { void Promise.all([driversQuery.refetch(), vehiclesQuery.refetch()]); }}>Retry</Button>
      </Stack>
    );
  }

  const selectedVehicle = selectedDriver
    ? vehicles.find((vehicle) => vehicle.id === selectedDriver.assignedVehicleId)
    : null;
  const activeDrivers = drivers.filter((driver) => String(driver.status || '').toUpperCase() === 'ACTIVE');
  const assignedVehicleDrivers = activeDrivers.filter((driver) => Boolean(driver.assignedVehicleId));
  const offShiftDrivers = drivers.filter((driver) => ['OFF_DUTY', 'INACTIVE'].includes(String(driver.status || '').toUpperCase()));
  const complianceIssues = drivers.filter((driver) => !driver.phone || !driver.licenseNumber);
  const selectedReadiness = selectedDriver ? driverReadinessScore(selectedDriver) : 0;
  const driverAlerts = [
    complianceIssues.length
      ? ['Compliance Missing', `${complianceIssues.length} driver${complianceIssues.length === 1 ? '' : 's'} need phone or license data`, 'High', trovanColors.semantic.danger]
      : null,
    activeDrivers.filter((driver) => !driver.assignedVehicleId).length
      ? ['Vehicle Assignment', `${activeDrivers.filter((driver) => !driver.assignedVehicleId).length} active driver${activeDrivers.filter((driver) => !driver.assignedVehicleId).length === 1 ? '' : 's'} without an assigned vehicle`, 'Review', trovanColors.semantic.warning]
      : null,
    offShiftDrivers.length
      ? ['Off Shift', `${offShiftDrivers.length} driver${offShiftDrivers.length === 1 ? '' : 's'} unavailable`, 'Info', trovanColors.semantic.blue]
      : null,
  ].filter((item): item is string[] => Boolean(item));

  return (
    <Box data-testid="drivers-page">
      {driversQuery.isError || vehiclesQuery.isError ? (
        <Alert severity="warning" sx={{ mb: 1.2 }} action={<Button disabled={driversQuery.isFetching || vehiclesQuery.isFetching} onClick={() => { void Promise.all([driversQuery.refetch(), vehiclesQuery.refetch()]); }}>Retry roster</Button>}>
          Roster refresh failed. Showing previously loaded records; assignments may not be current.
          {driversQuery.dataUpdatedAt ? ` Drivers last loaded: ${new Date(driversQuery.dataUpdatedAt).toLocaleString()}.` : ''}
          {vehiclesQuery.dataUpdatedAt ? ` Vehicles last loaded: ${new Date(vehiclesQuery.dataUpdatedAt).toLocaleString()}.` : ''}
        </Alert>
      ) : null}
      {notice ? (
        <Alert severity="success" onClose={() => setNotice(null)} sx={{ mb: 1.2 }}>
          {notice}
        </Alert>
      ) : null}
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', xl: 'minmax(0, 1fr) 430px' }, gap: 1.5 }}>
        <Box sx={{ minWidth: 0 }}>
          <Box className="workspace-metrics">
            <DriverMetric icon={<PersonOutlineOutlined />} label="Active roster" value={String(activeDrivers.length)} footer="Saved active driver records" />
            <DriverMetric icon={<LocalShippingOutlined />} label="Vehicle assignments" value={String(assignedVehicleDrivers.length)} footer="Active drivers with a vehicle" tone={trovanColors.semantic.teal} />
            <DriverMetric icon={<WarningAmberOutlined />} label="Off Shift" value={String(offShiftDrivers.length)} footer="Inactive/off duty" tone={trovanColors.semantic.purple} />
            <DriverMetric icon={<ShieldOutlined />} label="Compliance Issues" value={String(complianceIssues.length)} footer="Missing phone/license" tone={trovanColors.semantic.danger} />
          </Box>

          <Panel>
            <Stack className="workspace-toolbar" direction={{ xs: 'column', sm: 'row' }} alignItems={{ xs: 'stretch', sm: 'center' }} justifyContent="space-between" spacing={1} sx={{ px: 1.7, py: 1.35, borderBottom: '1px solid', borderColor: 'divider' }}>
              <Typography sx={{ fontSize: 16, fontWeight: 600 }}>Driver Roster</Typography>
              <Stack direction="row" spacing={1}>
                <TextField
                  size="small"
                  placeholder="Search drivers..."
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  sx={{ width: { xs: '100%', sm: 260 }, '& .MuiOutlinedInput-root': { height: 36, borderRadius: '9px' } }}
                  InputProps={{ startAdornment: <SearchOutlined sx={{ mr: 1, color: 'text.secondary', fontSize: 18 }} /> }}
                />
                <Button variant="outlined" size="small" onClick={openCreate}>Add Driver</Button>
              </Stack>
            </Stack>

            <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ px: 1.7, py: 1, borderBottom: '1px solid', borderColor: 'divider' }}>
              {[
                ['all', 'All Statuses'],
                ['active', 'Active roster'],
                ['assignedVehicle', 'Assigned vehicle'],
                ['offShift', 'Off Shift'],
                ['issue', 'Issues'],
              ].map(([key, label]) => (
                <Chip
                  key={key}
                  clickable
                  aria-pressed={filter === key}
                  label={label}
                  color={filter === key ? 'primary' : 'default'}
                  onClick={() => setFilter(key as FilterKey)}
                  sx={{ borderRadius: '999px' }}
                />
              ))}
            </Stack>

            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    {['Driver', 'Roster status', 'Assigned vehicle', 'Profile completeness', 'Actions'].map((label) => (
                      <TableCell key={label}>{label}</TableCell>
                    ))}
                  </TableRow>
                </TableHead>
                <TableBody>
                  {visibleDrivers.map((driver, index) => {
                    const vehicle = vehicles.find((item) => item.id === driver.assignedVehicleId);
                    const label = rosterStatusLabel(driver);
                    const readiness = driverReadinessScore(driver);
                    return (
                      <TableRow
                        key={driver.id}
                        hover
                        selected={driver.id === selectedDriver?.id}
                        tabIndex={0}
                        aria-label={`Select driver ${`${driver.firstName || ''} ${driver.lastName || ''}`.trim() || driver.id}`}
                        onClick={() => selectDriver(driver.id)}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            selectDriver(driver.id);
                          }
                        }}
                        sx={{ cursor: 'pointer', '&.Mui-selected': { bgcolor: alpha(trovanColors.copper[500], 0.08) } }}
                      >
                        <TableCell>
                          <Stack direction="row" spacing={1} alignItems="center">
                            <Avatar sx={{ width: 26, height: 26, bgcolor: index % 2 ? trovanColors.copper[500] : trovanColors.semantic.blue }}>
                              {(driver.firstName || 'D').slice(0, 1)}
                            </Avatar>
                            <Box>
                              <Typography sx={{ fontSize: 12, fontWeight: 600 }}>{driver.firstName} {driver.lastName}</Typography>
                              <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>{driver.id}</Typography>
                            </Box>
                          </Stack>
                        </TableCell>
                        <TableCell><Chip size="small" label={label} color={statusColor(label)} /></TableCell>
                        <TableCell>
                          {vehicle ? `${vehicle.id} ${vehicle.model || ''}` : 'No vehicle assigned'}
                        </TableCell>
                        <TableCell><Chip size="small" label={`${readiness}% saved`} color={readiness < 80 ? 'warning' : 'success'} /></TableCell>
                        <TableCell>
                          <Button size="small" variant="text" onClick={(event) => { event.stopPropagation(); openEdit(driver); }}>
                            Edit
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ px: 1.5, py: 1.15, borderTop: '1px solid #e3e8ef' }}>
              <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>Showing {visibleDrivers.length ? 1 : 0} to {visibleDrivers.length} of {drivers.length} drivers</Typography>
              <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>All matching drivers are shown.</Typography>
            </Stack>
          </Panel>

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '0.9fr 0.95fr' }, gap: 1.3, mt: 1.5 }}>
            <Panel sx={{ p: 1.55 }}>
              <Stack direction="row" justifyContent="space-between"><Typography sx={{ fontWeight: 600 }}>Profile completeness</Typography><Typography sx={{ fontSize: 12, color: 'text.secondary' }}>Saved driver fields</Typography></Stack>
              {drivers.slice(0, 5).map((driver, index) => (
                <Stack key={driver.id} direction="row" alignItems="center" spacing={1} sx={{ py: 0.6 }}>
                  <Typography sx={{ width: 20, fontSize: 12 }}>{index + 1}</Typography>
                  <Avatar sx={{ width: 22, height: 22 }}>{(driver.firstName || 'D').slice(0, 1)}</Avatar>
                  <Typography sx={{ flex: 1, fontSize: 12 }}>{driver.firstName} {driver.lastName}</Typography>
                  <Chip size="small" color={driverReadinessScore(driver) < 80 ? 'warning' : 'success'} label={`${driverReadinessScore(driver)}%`} />
                </Stack>
              ))}
            </Panel>

            <Panel sx={{ p: 1.55 }}>
              <Stack direction="row" justifyContent="space-between"><Typography sx={{ fontWeight: 600 }}>Alerts</Typography><Button size="small" onClick={() => setFilter('issue')}>View all</Button></Stack>
              {driverAlerts.length ? driverAlerts.map(([title, body, level, color]) => (
                <Stack key={title} direction="row" spacing={1} alignItems="center" sx={{ py: 1 }}>
                  <WarningAmberOutlined sx={{ color: String(color) }} />
                  <Box sx={{ flex: 1 }}><Typography sx={{ fontSize: 12, fontWeight: 600 }}>{title}</Typography><Typography sx={{ fontSize: 11, color: 'text.secondary' }}>{body}</Typography></Box>
                  <Typography sx={{ color: String(color), fontSize: 11, fontWeight: 600 }}>{level}</Typography>
                </Stack>
              )) : <Typography sx={{ mt: 1, fontSize: 12, color: 'text.secondary' }}>No driver alerts from saved roster data.</Typography>}
            </Panel>
          </Box>
        </Box>

        <DriverDetailSurface compact={compactDetails} open={mobileDetailsOpen} onClose={() => setMobileDetailsOpen(false)}>
          {selectedDriver ? (
            <>
              <Stack direction="row" spacing={1.4} alignItems="flex-start">
                <Avatar sx={{ width: 62, height: 62, bgcolor: trovanColors.copper[500] }}>{(selectedDriver.firstName || 'S').slice(0, 1)}</Avatar>
                <Box sx={{ flex: 1 }}>
                  <Typography sx={{ fontSize: 20, fontWeight: 600 }}>{selectedDriver.firstName} {selectedDriver.lastName}</Typography>
                  <Chip size="small" color={statusColor(rosterStatusLabel(selectedDriver))} label={rosterStatusLabel(selectedDriver)} sx={{ mt: 0.6 }} />
                </Box>
              </Stack>
              <Stack spacing={0.8} sx={{ mt: 1.7, color: 'text.secondary' }}>
                <Stack direction="row" spacing={1}><PhoneOutlined fontSize="small" /><Typography sx={{ fontSize: 13 }}>{selectedDriver.phone || 'Phone pending'}</Typography></Stack>
                <Stack direction="row" spacing={1}><MailOutlineOutlined fontSize="small" /><Typography sx={{ fontSize: 13 }}>{selectedDriver.email || 'Email pending'}</Typography></Stack>
                <Stack direction="row" spacing={1}><StarOutlined fontSize="small" /><Typography sx={{ fontSize: 13 }}>Profile completeness {selectedReadiness}%</Typography></Stack>
              </Stack>

              <Box sx={{ borderTop: '1px solid #e3e8ef', mt: 2, pt: 1.5 }}>
                <Stack direction="row" justifyContent="space-between"><Typography sx={{ fontWeight: 600 }}>Credentials</Typography><Button size="small" onClick={() => openEdit(selectedDriver)}>Edit</Button></Stack>
                {[
                  ['License Type', selectedDriver.licenseType || 'Not recorded', Boolean(selectedDriver.licenseType)],
                  ['License Number', selectedDriver.licenseNumber || 'Missing', Boolean(selectedDriver.licenseNumber)],
                  ['Status', String(selectedDriver.status || 'ACTIVE').replace(/_/g, ' '), String(selectedDriver.status || '').toUpperCase() === 'ACTIVE'],
                ].map(([cert, value, ok]) => (
                  <Stack key={String(cert)} direction="row" alignItems="center" spacing={1} sx={{ py: 0.7 }}>
                    <ShieldOutlined sx={{ color: trovanColors.semantic.warning, fontSize: 17 }} />
                    <Typography sx={{ flex: 1, fontSize: 12 }}>{String(cert)}: {String(value)}</Typography>
                    <Chip size="small" color={ok ? 'success' : 'warning'} label={ok ? 'Saved' : 'Needed'} />
                  </Stack>
                ))}
                <Box sx={{ mt: 0.8 }}>
                  <Typography sx={{ fontSize: 12, color: 'text.secondary', mb: 0.65 }}>
                    Certifications used for route eligibility
                  </Typography>
                  <Stack direction="row" spacing={0.7} flexWrap="wrap" useFlexGap data-testid="driver-certifications">
                    {selectedDriver.certifications?.length ? selectedDriver.certifications.map((certification) => (
                      <Chip key={certification} size="small" color="info" label={certification} />
                    )) : (
                      <Chip size="small" variant="outlined" label="None recorded" />
                    )}
                  </Stack>
                </Box>
              </Box>

              <Box sx={{ borderTop: '1px solid #e3e8ef', mt: 1.5, pt: 1.5 }}>
                <Typography sx={{ fontWeight: 600, mb: 1 }}>Assigned vehicle</Typography>
                <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{selectedVehicle ? `${selectedVehicle.id} (${selectedVehicle.model || 'Vehicle'})` : 'No vehicle assigned'}</Typography>
                <Typography sx={{ fontSize: 12, color: 'text.secondary', mt: 0.5 }}>Live route, ETA, hours-of-service, and performance data are not inferred from this roster record. Review Dispatch or Tracking when live data is available.</Typography>
              </Box>
            </>
          ) : (
            <Typography color="text.secondary">No driver selected.</Typography>
          )}
        </DriverDetailSurface>
      </Box>

      <Dialog open={dialogOpen} onClose={closeDialog} fullWidth maxWidth="sm" aria-labelledby="driver-editor-title">
        <DialogTitle id="driver-editor-title">{editingDriver ? 'Edit Driver' : 'Add Driver'}</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, '&.MuiDialogContent-root': { pt: 2 } }}>
          {saveError ? <Alert severity="error" ref={saveErrorRef} tabIndex={-1}>{saveError} Your entered details have been kept.</Alert> : null}
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
            <TextField label="First name" value={formData.firstName} onChange={(event) => setFormData((current) => ({ ...current, firstName: event.target.value }))} fullWidth />
            <TextField label="Last name" value={formData.lastName} onChange={(event) => setFormData((current) => ({ ...current, lastName: event.target.value }))} fullWidth />
          </Stack>
          <TextField label="Email" value={formData.email} onChange={(event) => setFormData((current) => ({ ...current, email: event.target.value }))} />
          <TextField label="Phone" value={formData.phone} onChange={(event) => setFormData((current) => ({ ...current, phone: event.target.value }))} />
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
            <TextField label="License number" value={formData.licenseNumber} onChange={(event) => setFormData((current) => ({ ...current, licenseNumber: event.target.value }))} fullWidth />
            <TextField select label="License type" value={formData.licenseType} onChange={(event) => setFormData((current) => ({ ...current, licenseType: event.target.value }))} fullWidth>
              <MenuItem value="CLASS_C">Class C</MenuItem>
              <MenuItem value="CLASS_B">Class B</MenuItem>
              <MenuItem value="CLASS_A">Class A</MenuItem>
            </TextField>
          </Stack>
          <TextField
            label="Certifications"
            value={formData.certifications}
            helperText="Comma-separated: hazmat, cold_chain, forklift, glass handling"
            onChange={(event) => setFormData((current) => ({ ...current, certifications: event.target.value }))}
          />
          <TextField select label="Assigned vehicle" value={formData.assignedVehicleId} onChange={(event) => setFormData((current) => ({ ...current, assignedVehicleId: event.target.value }))}>
            <MenuItem value="">None</MenuItem>
            {vehicles.map((vehicle) => <MenuItem key={vehicle.id} value={vehicle.id}>{vehicle.make} {vehicle.model} • {vehicle.licensePlate}</MenuItem>)}
          </TextField>
          <TextField select label="Status" value={formData.status} onChange={(event) => setFormData((current) => ({ ...current, status: event.target.value }))}>
            <MenuItem value="ACTIVE">Active</MenuItem>
            <MenuItem value="OFF_DUTY">Off shift</MenuItem>
            <MenuItem value="INACTIVE">Inactive</MenuItem>
          </TextField>
          <TextField label="Notes" multiline minRows={3} value={formData.notes} onChange={(event) => setFormData((current) => ({ ...current, notes: event.target.value }))} />
        </DialogContent>
        <DialogActions>
          <Button onClick={closeDialog} disabled={saving}>Cancel</Button>
          <Button variant="contained" disabled={saving} onClick={() => void handleSubmit()}>{saving ? 'Saving…' : 'Save Driver'}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
