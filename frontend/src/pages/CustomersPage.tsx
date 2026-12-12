import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useSearchParams } from '../router';
import {
  AccessTimeOutlined,
  AddOutlined,
  DownloadOutlined,
  EditOutlined,
  EmailOutlined,
  Inventory2Outlined,
  LocalShippingOutlined,
  MoreHorizOutlined,
  PhoneOutlined,
  SearchOutlined,
  ShoppingCartOutlined,
  TrackChangesOutlined,
} from '@mui/icons-material';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Grid,
  IconButton,
  LinearProgress,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tabs,
  TextField,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import LoadingState from '../components/ui/LoadingState';
import {
  getCustomerErrorMessage,
  type CustomerFormInput,
  type CustomerRecord,
  useCreateCustomerMutation,
  useCustomersQuery,
  useUpdateCustomerMutation,
} from '../services/customersApi';
import { useJobsQuery } from '../services/jobsApi';
import { trovanColors } from '../theme/designTokens';

function buildConstraintsSummary(formData: Record<string, string>) {
  return [
    formData.serviceTime ? 'Service time: ' + formData.serviceTime : '',
    formData.timeWindows ? 'Time windows: ' + formData.timeWindows : '',
    formData.callAheadRequired ? 'Call ahead required' : '',
    formData.gateCode ? 'Gate code: ' + formData.gateCode : '',
    formData.dockHours ? 'Dock hours: ' + formData.dockHours : '',
    formData.vehicleRestrictions ? 'Vehicle restrictions: ' + formData.vehicleRestrictions : '',
    formData.signatureRequired ? 'Signature required' : '',
    formData.weekendRestrictions ? 'Weekend restrictions: ' + formData.weekendRestrictions : '',
    formData.preferredTerritory ? 'Preferred territory: ' + formData.preferredTerritory : '',
    formData.additionalConstraints ? formData.additionalConstraints : '',
  ].filter(Boolean).join('\n');
}

const parseCustomerCsvLine = (line: string) => {
  const values: string[] = [];
  let current = '';
  let quoted = false;

  for (const character of line) {
    if (character === '"') {
      quoted = !quoted;
    } else if (character === ',' && !quoted) {
      values.push(current.trim());
      current = '';
    } else {
      current += character;
    }
  }

  values.push(current.trim());
  return values.map((value) => value.replace(/^"|"$/g, ''));
};

const parseCustomerImportFile = async (file: File): Promise<CustomerFormInput[]> => {
  const text = await file.text();
  if (file.name.toLowerCase().endsWith('.json')) {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        name: String(item.name || item.customerName || '').trim(),
        phone: typeof item.phone === 'string' ? item.phone : undefined,
        email: typeof item.email === 'string' ? item.email : undefined,
        businessName: typeof item.businessName === 'string' ? item.businessName : typeof item.industry === 'string' ? item.industry : undefined,
        defaultAddress: typeof item.defaultAddress === 'string' ? item.defaultAddress : typeof item.address === 'string' ? item.address : undefined,
        notes: typeof item.notes === 'string' ? item.notes : undefined,
        exceptions: typeof item.exceptions === 'string' ? item.exceptions : typeof item.deliveryRules === 'string' ? item.deliveryRules : undefined,
      }))
      .filter((item) => item.name);
  }

  const [headerLine, ...rows] = text.split(/\r?\n/).filter((line) => line.trim());
  if (!headerLine) return [];
  const headers = parseCustomerCsvLine(headerLine).map((header) => header.trim());

  return rows
    .map((row) => {
      const values = parseCustomerCsvLine(row);
      const record = headers.reduce<Record<string, string>>((accumulator, header, index) => {
        accumulator[header] = values[index] || '';
        return accumulator;
      }, {});
      return {
        name: (record.name || record.customerName || '').trim(),
        phone: record.phone || undefined,
        email: record.email || undefined,
        businessName: record.businessName || record.industry || undefined,
        defaultAddress: record.defaultAddress || record.address || undefined,
        notes: record.notes || undefined,
        exceptions: record.exceptions || record.deliveryRules || undefined,
      };
    })
    .filter((item) => item.name);
};

const emptyForm = {
  name: '',
  phone: '',
  email: '',
  businessName: '',
  defaultAddress: '',
  notes: '',
  serviceTime: '',
  timeWindows: '',
  callAheadRequired: '',
  gateCode: '',
  dockHours: '',
  vehicleRestrictions: '',
  signatureRequired: '',
  weekendRestrictions: '',
  preferredTerritory: '',
  additionalConstraints: '',
};

function PrototypePanel({ children, sx }: { children: React.ReactNode; sx?: object }) {
  return (
    <Box
      sx={{
        bgcolor: 'background.paper',
        color: 'text.primary',
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: '13px',
        boxShadow: (theme) =>
          theme.palette.mode === 'dark'
            ? '0 18px 44px rgba(0,0,0,.26)'
            : '0 8px 24px rgba(16,24,40,.07)',
        overflow: 'hidden',
        ...sx,
      }}
    >
      {children}
    </Box>
  );
}

function CustomerDetailSurface({ children, compact, open, onClose }: {
  children: React.ReactNode;
  compact: boolean;
  open: boolean;
  onClose: () => void;
}) {
  if (!compact) return <PrototypePanel sx={{ minHeight: 720 }}>{children}</PrototypePanel>;
  return (
    <Dialog fullScreen open={open} onClose={onClose} aria-labelledby="customer-detail-title">
      <DialogTitle id="customer-detail-heading" sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1}>
          <Typography id="customer-detail-title" component="span" variant="h6">Customer details</Typography>
          <Button autoFocus onClick={onClose}>Back to customers</Button>
        </Stack>
      </DialogTitle>
      <DialogContent sx={{ p: 0 }}>{children}</DialogContent>
    </Dialog>
  );
}

function MetricCard({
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
    <PrototypePanel sx={{ minHeight: 104, p: 1.55 }}>
      <Stack direction="row" spacing={1.25} alignItems="center">
        <Box
          sx={{
            width: 42,
            height: 42,
            borderRadius: '50%',
            display: 'grid',
            placeItems: 'center',
            color: tone,
            bgcolor: alpha(tone, 0.13),
          }}
        >
          {icon}
        </Box>
        <Box>
          <Typography sx={{ fontSize: 12, fontWeight: 600, color: 'text.secondary' }}>{label}</Typography>
          <Typography sx={{ mt: 0.25, fontSize: 23, fontWeight: 600, letterSpacing: '-0.04em' }}>{value}</Typography>
        </Box>
      </Stack>
      <Typography sx={{ mt: 1.35, fontSize: 12, color: 'text.secondary', fontWeight: 400 }}>
        {footer}
      </Typography>
    </PrototypePanel>
  );
}

function CustomerBadge({ name, index }: { name: string; index: number }) {
  const colors = [trovanColors.semantic.success, '#111827', trovanColors.semantic.blue, trovanColors.semantic.teal, trovanColors.semantic.purple];
  return (
    <Box
      sx={{
        width: 30,
        height: 30,
        borderRadius: '50%',
        bgcolor: colors[index % colors.length],
        color: '#fff',
        display: 'grid',
        placeItems: 'center',
        fontSize: 11,
        fontWeight: 600,
        flex: '0 0 auto',
      }}
    >
      {name.slice(0, 2).toUpperCase()}
    </Box>
  );
}

export default function CustomersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const theme = useTheme();
  const compactDetails = useMediaQuery(theme.breakpoints.down('md'));
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const isDark = theme.palette.mode === 'dark';
  const softSurface = isDark ? alpha(trovanColors.dark.surfaceAlt, 0.72) : '#fff';
  const selectedSurface = alpha(trovanColors.copper[500], isDark ? 0.18 : 0.09);
  const hoverSurface = isDark ? alpha('#FFFFFF', 0.04) : alpha(trovanColors.brand.navy950, 0.025);
  const customersQuery = useCustomersQuery();
  const jobsQuery = useJobsQuery();
  const createCustomerMutation = useCreateCustomerMutation();
  const updateCustomerMutation = useUpdateCustomerMutation();
  const customers = customersQuery.data ?? [];
  const jobs = jobsQuery.data ?? [];
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const loading =
    customersQuery.isLoading ||
    jobsQuery.isLoading ||
    false;
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [search, setSearch] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [detailTab, setDetailTab] = useState(0);
  const [editingCustomer, setEditingCustomer] = useState<CustomerRecord | null>(null);
  const [formData, setFormData] = useState(emptyForm);
  const [selectedSegment, setSelectedSegment] = useState('All');
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveInFlight = useRef(false);
  const saveErrorRef = useRef<HTMLDivElement | null>(null);
  const savingCustomer = createCustomerMutation.isPending || updateCustomerMutation.isPending;
  const closeCustomerEditor = () => {
    if (!saveInFlight.current) setDialogOpen(false);
  };
  useEffect(() => {
    if (saveError) saveErrorRef.current?.focus();
  }, [saveError]);
  const requestedCustomerId = searchParams.get('customerId') || '';
  const requestedCustomerExists = customers.some((customer) => customer.id === requestedCustomerId);
  const selectCustomer = (customerId: string) => {
    setSelectedCustomerId(customerId);
    setMobileDetailsOpen(true);
    if (requestedCustomerId === customerId) return;
    const next = new URLSearchParams(searchParams);
    next.set('customerId', customerId);
    setSearchParams(next);
  };

  useEffect(() => {
    if (requestedCustomerId && requestedCustomerExists) {
      setMobileDetailsOpen(true);
    }
  }, [requestedCustomerExists, requestedCustomerId]);

  useEffect(() => {
    if (!customers.length) {
      setSelectedCustomerId('');
      return;
    }
    if (requestedCustomerId && customers.some((customer) => customer.id === requestedCustomerId)) {
      if (selectedCustomerId !== requestedCustomerId) setSelectedCustomerId(requestedCustomerId);
      return;
    }
    if (!selectedCustomerId || !customers.some((customer) => customer.id === selectedCustomerId)) {
      setSelectedCustomerId(customers[0].id);
    }
  }, [customers, requestedCustomerId, selectedCustomerId]);

  const selectedCustomer = useMemo(
    () => customers.find((customer) => customer.id === selectedCustomerId) || customers[0] || null,
    [customers, selectedCustomerId],
  );

  const visibleCustomers = useMemo(() => {
    const normalized = search.trim().toLowerCase();
    return customers
      .filter((customer) => selectedSegment === 'All' || (customer.businessName || 'Uncategorized') === selectedSegment)
      .filter((customer) => !normalized || [customer.name, customer.businessName, customer.defaultAddress, customer.address, customer.email, customer.phone]
        .join(' ')
        .toLowerCase()
        .includes(normalized));
  }, [customers, search, selectedSegment]);

  const segmentLabels = useMemo(() => {
    const labels = Array.from(new Set(customers.map((customer) => customer.businessName || 'Uncategorized'))).sort();
    return ['All', ...labels];
  }, [customers]);

  const jobsByCustomer = useMemo(() => {
    const byCustomer = new Map<string, typeof jobs>();
    customers.forEach((customer) => {
      const normalizedName = customer.name.toLowerCase();
      byCustomer.set(
        customer.id,
        jobs.filter((job) =>
          job.customerId === customer.id ||
          String(job.customerName || '').toLowerCase() === normalizedName,
        ),
      );
    });
    return byCustomer;
  }, [customers, jobs]);

  const selectedCustomerJobs = selectedCustomer
    ? jobsByCustomer.get(selectedCustomer.id) ?? []
    : [];
  const openSelectedJobs = selectedCustomerJobs.filter((job) =>
    !['completed', 'delivered', 'cancelled'].includes(String(job.status || '').toLowerCase()),
  );
  const completedCustomerJobs = jobs.filter((job) =>
    ['completed', 'delivered'].includes(String(job.status || '').toLowerCase()),
  ).length;
  const constrainedCustomers = customers.filter((customer) =>
    Boolean(customer.exceptions?.trim()),
  ).length;

  const openCreate = () => {
    setSaveError(null);
    setEditingCustomer(null);
    setFormData(emptyForm);
    setDialogOpen(true);
  };

  const openEdit = (customer: CustomerRecord) => {
    setSaveError(null);
    setEditingCustomer(customer);
    setFormData({
      ...emptyForm,
      name: customer.name || '',
      phone: customer.phone || '',
      email: customer.email || '',
      businessName: customer.businessName || '',
      defaultAddress: customer.defaultAddress || customer.address || '',
      notes: customer.notes || '',
      additionalConstraints: customer.exceptions || '',
    });
    setDialogOpen(true);
  };

  const handleImportSelection = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const candidates = await parseCustomerImportFile(file);
      if (!candidates.length) {
        setImportError('No valid customer rows were found. Include at least a name or customerName column.');
        return;
      }
      await Promise.all(candidates.map((customer) => createCustomerMutation.mutateAsync(customer)));
      setImportDialogOpen(false);
      setImportError(null);
      setNotice(`${candidates.length} customer${candidates.length === 1 ? '' : 's'} imported.`);
    } catch (error) {
      console.error('Failed to import customers', error);
      setImportError('Import supports JSON arrays or CSV files with name, phone, email, businessName, address, notes, and exceptions columns.');
    } finally {
      event.target.value = '';
    }
  };

  const handleSubmit = async () => {
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    setSaveError(null);
    const payload: CustomerFormInput = {
      name: formData.name,
      phone: formData.phone,
      email: formData.email,
      businessName: formData.businessName,
      defaultAddress: formData.defaultAddress,
      notes: formData.notes,
      exceptions: buildConstraintsSummary(formData),
    };

    try {
      if (editingCustomer) {
        await updateCustomerMutation.mutateAsync({ id: editingCustomer.id, updates: payload });
      } else {
        await createCustomerMutation.mutateAsync(payload);
      }
      setDialogOpen(false);
      setNotice(editingCustomer ? 'Customer updated.' : 'Customer created.');
    } catch (error) {
      setSaveError(getCustomerErrorMessage(error));
    } finally {
      saveInFlight.current = false;
    }
  };

  if (loading) {
    return <LoadingState label="Loading customers..." minHeight="50vh" />;
  }

  if (customersQuery.isError || jobsQuery.isError) {
    return (
      <Stack spacing={1.25} sx={{ maxWidth: 640, py: 4 }}>
        <Alert severity="error">Unable to load customers and related jobs. No customer counts are shown while this data is unavailable.</Alert>
        <Button variant="outlined" onClick={() => { void Promise.all([customersQuery.refetch(), jobsQuery.refetch()]); }}>Retry</Button>
      </Stack>
    );
  }

  return (
    <Box data-testid="customers-page">
      <input ref={importInputRef} type="file" hidden accept=".csv,.json" onChange={handleImportSelection} />
      {notice ? (
        <Alert severity="success" onClose={() => setNotice(null)} sx={{ mb: 1.2 }}>
          {notice}
        </Alert>
      ) : null}
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', xl: 'minmax(0, 1fr) 480px' }, gap: 1.5 }}>
        <Box sx={{ minWidth: 0 }}>
          <Stack className="workspace-toolbar" direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1.75 }}>
            <Stack direction="row" spacing={1.1}>
              <Button variant="contained" startIcon={<AddOutlined />} onClick={openCreate}>Add Customer</Button>
              <Button variant="outlined" startIcon={<DownloadOutlined />} onClick={() => setImportDialogOpen(true)}>Import</Button>
            </Stack>
          </Stack>

          <Box className="workspace-metrics">
            <MetricCard icon={<TrackChangesOutlined />} label="Completed Jobs" value={`${completedCustomerJobs}`} footer="Live job status" tone={trovanColors.semantic.success} />
            <MetricCard icon={<LocalShippingOutlined />} label="Customer Jobs" value={`${jobs.length}`} footer="Open and historical jobs" />
            <MetricCard icon={<AccessTimeOutlined />} label="Customers" value={`${customers.length}`} footer="Loaded customer records" tone={trovanColors.semantic.warning} />
            <MetricCard icon={<Inventory2Outlined />} label="Constraint Notes" value={`${constrainedCustomers}`} footer="Customers with delivery rules" tone={trovanColors.semantic.purple} />
          </Box>

          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" sx={{ mb: 1.2 }}>
            <Typography sx={{ fontSize: 13, fontWeight: 600, mr: 0.4 }}>Business name</Typography>
            {segmentLabels.map((label) => (
              <Button
                key={label}
                aria-pressed={label === selectedSegment}
                variant={label === selectedSegment ? 'outlined' : 'text'}
                size="small"
                onClick={() => setSelectedSegment(label)}
                sx={{
                  minHeight: 34,
                  color: label === selectedSegment ? (isDark ? trovanColors.copper[200] : trovanColors.copper[600]) : 'text.primary',
                  bgcolor: label === selectedSegment ? alpha(trovanColors.copper[500], isDark ? 0.18 : 0.07) : softSurface,
                  border: '1px solid',
                  borderColor: 'divider',
                }}
              >
                {label}
              </Button>
            ))}
            <Box sx={{ flex: 1 }} />
            <Button
              variant="text"
              size="small"
              onClick={() => {
                setSearch('');
                setSelectedSegment('All');
                setNotice('Customer filters cleared.');
              }}
            >
              Clear
            </Button>
          </Stack>

          <PrototypePanel>
            <Stack direction="row" spacing={1} sx={{ p: 1.25, borderBottom: '1px solid', borderColor: 'divider' }}>
              <TextField
                size="small"
                placeholder="Search customers..."
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                sx={{ flex: 1, '& .MuiOutlinedInput-root': { height: 36, borderRadius: '9px' } }}
                InputProps={{ startAdornment: <SearchOutlined sx={{ mr: 1, color: 'text.secondary', fontSize: 18 }} /> }}
              />
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    {['Customer', 'Business name', 'Open jobs', 'Completion', 'Last job activity', 'Actions'].map((label) => (
                      <TableCell key={label} sx={{ display: ['Business name', 'Open jobs', 'Completion', 'Last job activity'].includes(label) ? { xs: 'none', md: 'table-cell' } : 'table-cell' }}>
                        {label}
                      </TableCell>
                    ))}
                  </TableRow>
                </TableHead>
                <TableBody>
                  {visibleCustomers.map((customer, index) => {
                    const selected = customer.id === selectedCustomer?.id;
                    const customerJobs = jobsByCustomer.get(customer.id) ?? [];
                    const openJobs = customerJobs.filter((job) =>
                      !['completed', 'delivered', 'cancelled'].includes(String(job.status || '').toLowerCase()),
                    ).length;
                    const completedJobs = customerJobs.filter((job) =>
                      ['completed', 'delivered'].includes(String(job.status || '').toLowerCase()),
                    ).length;
                    const completionRate = customerJobs.length
                      ? Math.round((completedJobs / customerJobs.length) * 100)
                      : 0;
                    const lastJobDate = customerJobs
                      .map((job) => job.updatedAt || job.createdAt)
                      .filter(Boolean)
                      .sort()
                      .at(-1);
                    return (
                      <TableRow
                        key={customer.id}
                        hover
                        selected={selected}
                        tabIndex={0}
                        aria-label={`Select customer ${customer.name}`}
                        onClick={() => selectCustomer(customer.id)}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            selectCustomer(customer.id);
                          }
                        }}
                        sx={{
                          cursor: 'pointer',
                          '&:hover': { bgcolor: hoverSurface },
                          '&.Mui-selected': {
                            bgcolor: selectedSurface,
                            '&:hover': { bgcolor: selectedSurface },
                          },
                        }}
                      >
                        <TableCell>
                          <Stack direction="row" spacing={1} alignItems="center">
                            <CustomerBadge name={customer.name} index={index} />
                            <Box>
                              <Typography sx={{ fontSize: 12, fontWeight: 600 }}>{customer.name}</Typography>
                              <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>{customer.id}</Typography>
                            </Box>
                          </Stack>
                        </TableCell>
                        <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>{customer.businessName || '—'} </TableCell>
                        <TableCell sx={{ display: { xs: 'none', md: 'table-cell' }, color: openJobs > 8 ? trovanColors.semantic.danger : trovanColors.semantic.blue, fontWeight: 600 }}>{openJobs}</TableCell>
                        <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>
                          <Typography sx={{ fontSize: 12, fontWeight: 600 }}>{customerJobs.length ? `${completionRate}% completed` : 'No jobs'}</Typography>
                          {customerJobs.length ? <LinearProgress aria-label={`${customer.name} job completion`} variant="determinate" value={completionRate} sx={{ mt: 0.45, height: 5, borderRadius: 99 }} /> : null}
                        </TableCell>
                        <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>{lastJobDate ? new Date(lastJobDate).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'}</TableCell>
                        <TableCell>
                          <IconButton
                            size="small"
                            aria-label={`Edit ${customer.name}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              openEdit(customer);
                            }}
                          >
                            <MoreHorizOutlined fontSize="small" />
                          </IconButton>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
            <Stack direction={{ xs: 'column', sm: 'row' }} alignItems={{ xs: 'flex-start', sm: 'center' }} justifyContent="space-between" spacing={0.35} sx={{ px: 1.5, py: 1.15, borderTop: '1px solid', borderColor: 'divider' }}>
              <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>
                Showing 1 to {visibleCustomers.length} of {Math.max(customers.length, visibleCustomers.length)} customers
              </Typography>
              <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>All matching customers are shown.</Typography>
            </Stack>
          </PrototypePanel>
        </Box>

        <CustomerDetailSurface compact={compactDetails} open={mobileDetailsOpen} onClose={() => setMobileDetailsOpen(false)}>
          {selectedCustomer ? (
            <>
              <Stack direction="row" spacing={1.5} alignItems="center" sx={{ p: 2, pb: 1.2 }}>
                <Box sx={{ width: 54, height: 54, borderRadius: '50%', bgcolor: trovanColors.semantic.success, color: '#fff', display: 'grid', placeItems: 'center' }}>
                  <ShoppingCartOutlined />
                </Box>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography sx={{ fontSize: 20, fontWeight: 600 }}>{selectedCustomer.name}</Typography>
                  <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>{selectedCustomer.id} • {selectedCustomer.businessName || 'Customer'}</Typography>
                </Box>
                <IconButton size="small" aria-label="Edit customer" onClick={() => openEdit(selectedCustomer)}><EditOutlined fontSize="small" /></IconButton>
              </Stack>

              <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 1, px: 2, pb: 1.5 }}>
                {[
                  [`${selectedCustomerJobs.length}`, 'Jobs'],
                  [`${openSelectedJobs.length}`, 'Open'],
                  [selectedCustomer.email ? '1' : '0', 'Email'],
                  [selectedCustomer.phone ? '1' : '0', 'Phone'],
                ].map(([value, label]) => {
                  return (
                    <Box key={label} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: '9px', p: 1, textAlign: 'center', bgcolor: softSurface }}>
                      <Typography sx={{ fontSize: 15, fontWeight: 600 }}>{value}</Typography>
                      <Typography sx={{ fontSize: 10, color: 'text.secondary' }}>{label}</Typography>
                    </Box>
                  );
                })}
              </Box>

              <Tabs variant="scrollable" scrollButtons="auto" value={detailTab} onChange={(_, value) => setDetailTab(value)} sx={{ px: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
                <Tab label="Overview" />
                <Tab label={`Locations (${selectedCustomer.defaultAddress || selectedCustomer.address ? 1 : 0})`} />
                <Tab label={`Contacts (${Number(Boolean(selectedCustomer.email)) + Number(Boolean(selectedCustomer.phone))})`} />
                <Tab label="Jobs" />
              </Tabs>

              <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5, p: 2 }}>
                {detailTab === 0 ? <Box>
                  <Typography sx={{ fontWeight: 600, mb: 1 }}>Company Summary</Typography>
                  <Typography sx={{ fontSize: 13, color: 'text.secondary', lineHeight: 1.55 }}>
                    {selectedCustomer.notes || 'No company notes recorded.'}
                  </Typography>
                  <Typography sx={{ fontWeight: 600, mt: 2, mb: 1 }}>Delivery rules</Typography>
                  <Typography sx={{ fontSize: 13, color: 'text.secondary', lineHeight: 1.55 }}>{selectedCustomer.exceptions || 'No customer rules saved.'}</Typography>
                </Box> : null}
                {detailTab === 1 ? <Box>
                  <Typography sx={{ fontWeight: 600, mb: 1 }}>Service address</Typography>
                  <Typography sx={{ fontSize: 13, color: 'text.secondary' }}>{selectedCustomer.defaultAddress || selectedCustomer.address || 'No address saved.'}</Typography>
                  <Typography sx={{ mt: 1.2, fontSize: 12, color: 'text.secondary' }}>Customer records do not include service-area geometry, so this workspace does not show an unrelated fleet map here.</Typography>
                </Box> : null}
                {detailTab === 2 ? <Box>
                  <Typography sx={{ fontWeight: 600, mb: 1 }}>Contact methods</Typography>
                  {[
                    selectedCustomer.email ? ['Email', selectedCustomer.email] : null,
                    selectedCustomer.phone ? ['Phone', selectedCustomer.phone] : null,
                  ].filter((item): item is string[] => Boolean(item)).map(([title, detail]) => (
                    <Stack key={`${title}-${detail}`} direction="row" spacing={1} alignItems="center" sx={{ mb: 1.2 }}>
                      {title === 'Email' ? <EmailOutlined sx={{ color: trovanColors.copper[600] }} /> : <PhoneOutlined sx={{ color: trovanColors.copper[600] }} />}
                      <Box><Typography sx={{ fontSize: 12, fontWeight: 600 }}>{title}</Typography><Typography sx={{ fontSize: 12, color: 'text.secondary' }}>{detail}</Typography></Box>
                    </Stack>
                  ))}
                  {!selectedCustomer.email && !selectedCustomer.phone ? <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>No contact methods saved.</Typography> : null}
                </Box> : null}
                {detailTab === 3 ? <Stack spacing={1}>
                  <Typography sx={{ fontWeight: 600 }}>Related jobs</Typography>
                  {selectedCustomerJobs.length ? selectedCustomerJobs.map((job) => <Box key={job.id} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.25, p: 1.2 }}><Typography sx={{ fontSize: 12, fontWeight: 700 }}>{job.id}</Typography><Typography sx={{ fontSize: 12, color: 'text.secondary' }}>{job.deliveryAddress || 'Address pending'} · {String(job.status || 'Unknown').replace(/_/g, ' ')}</Typography></Box>) : <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>No related jobs are loaded for this customer.</Typography>}
                </Stack> : null}
              </Box>
            </>
          ) : (
            <Typography sx={{ p: 2, color: 'text.secondary' }}>No customer selected.</Typography>
          )}
        </CustomerDetailSurface>
      </Box>

      <Dialog open={dialogOpen} onClose={closeCustomerEditor} fullWidth maxWidth="md" aria-labelledby="customer-editor-title">
        <DialogTitle id="customer-editor-title">{editingCustomer ? 'Edit Customer' : 'Add Customer'}</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, '&.MuiDialogContent-root': { pt: 2 } }}>
          {saveError ? <Alert severity="error" tabIndex={-1} ref={saveErrorRef}>{saveError}</Alert> : null}
          <Grid container spacing={2}>
            <Grid item xs={12} md={6}><TextField label="Customer name" value={formData.name} onChange={(event) => setFormData((current) => ({ ...current, name: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12} md={6}><TextField label="Business name" value={formData.businessName} onChange={(event) => setFormData((current) => ({ ...current, businessName: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12} md={6}><TextField label="Phone" value={formData.phone} onChange={(event) => setFormData((current) => ({ ...current, phone: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12} md={6}><TextField label="Email" value={formData.email} onChange={(event) => setFormData((current) => ({ ...current, email: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12}><TextField label="Default address" value={formData.defaultAddress} onChange={(event) => setFormData((current) => ({ ...current, defaultAddress: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12}><TextField label="Notes" multiline minRows={3} value={formData.notes} onChange={(event) => setFormData((current) => ({ ...current, notes: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12} md={6}><TextField label="Service time" value={formData.serviceTime} onChange={(event) => setFormData((current) => ({ ...current, serviceTime: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12} md={6}><TextField label="Time windows" value={formData.timeWindows} onChange={(event) => setFormData((current) => ({ ...current, timeWindows: event.target.value }))} fullWidth /></Grid>
            <Grid item xs={12}><TextField label="Additional constraints" multiline minRows={3} value={formData.additionalConstraints} onChange={(event) => setFormData((current) => ({ ...current, additionalConstraints: event.target.value }))} fullWidth /></Grid>
          </Grid>
        </DialogContent>
        <DialogActions>
          <Button disabled={savingCustomer} onClick={closeCustomerEditor}>Cancel</Button>
          <Button variant="contained" disabled={savingCustomer} onClick={() => void handleSubmit()}>{savingCustomer ? 'Saving…' : 'Save Customer'}</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={importDialogOpen} onClose={() => setImportDialogOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>Import Customers</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }}>
          <Typography variant="body2" color="text.secondary">
            Import CSV or JSON customer rows. Supported fields: name, phone, email, businessName, address, notes, and exceptions.
          </Typography>
          {importError ? <Alert severity="error">{importError}</Alert> : null}
          <Button variant="outlined" startIcon={<DownloadOutlined />} onClick={() => importInputRef.current?.click()}>
            Choose file
          </Button>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setImportDialogOpen(false)}>Cancel</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
