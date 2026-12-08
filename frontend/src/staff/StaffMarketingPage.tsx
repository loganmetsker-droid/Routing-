import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Box, Button, CircularProgress, Divider, MenuItem, Stack, TextField, Typography,
} from '@mui/material';
import { ApiError } from '../services/apiClient';
import WebsiteReceiptLookup from './WebsiteReceiptLookup';
import {
  listStaffBounces, listStaffLeads, updateStaffLeadStatus,
  type StaffBounce, type StaffLead, type StaffLeadStatus,
} from '../services/staffMarketing';

type View = 'leads' | 'bounces';
const statuses: StaffLeadStatus[] = ['new', 'contacted', 'qualified', 'closed'];
const eyebrow = { color: '#738078', fontSize: 11, fontWeight: 800, letterSpacing: '.16em', textTransform: 'uppercase' } as const;

function errorMessage(cause: unknown) {
  if (cause instanceof ApiError && cause.status === 403) return 'This account is not approved for Trovan staff access.';
  return cause instanceof Error ? cause.message : 'The request could not be completed.';
}

function formatTime(value?: string | null) {
  if (!value) return 'Time unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Time unavailable' : date.toLocaleString();
}

export default function StaffMarketingPage({ view }: { view: View }) {
  const [leads, setLeads] = useState<StaffLead[] | null>(null);
  const [bounces, setBounces] = useState<StaffBounce[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (view === 'leads') setLeads((await listStaffLeads()).leads);
      else setBounces((await listStaffBounces()).bounces);
    } catch (cause) {
      if (view === 'leads') setLeads(null);
      else setBounces(null);
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [view]);

  useEffect(() => { void load(); }, [load]);

  const filteredLeads = useMemo(() => leads?.filter((lead) =>
    `${lead.name} ${lead.company} ${lead.workEmail} ${lead.requestType}`
      .toLowerCase().includes(query.trim().toLowerCase())) ?? [], [leads, query]);
  const filteredBounces = useMemo(() => bounces?.filter((bounce) =>
    `${bounce.bounceName} ${bounce.bounceType} ${bounce.messageId} ${bounce.leadId || ''}`
      .toLowerCase().includes(query.trim().toLowerCase())) ?? [], [bounces, query]);

  const changeStatus = async (lead: StaffLead, status: StaffLeadStatus) => {
    if (status === lead.status || savingId) return;
    setSavingId(lead.id);
    setError(null);
    setNotice(null);
    try {
      await updateStaffLeadStatus(lead.id, status);
      const refreshed = (await listStaffLeads()).leads;
      setLeads(refreshed);
      if (refreshed.find((item) => item.id === lead.id)?.status !== status) {
        setError('The status change could not be confirmed from the lead list. Refresh before another action.');
      } else {
        setNotice(`${lead.company} is now ${status}.`);
      }
    } catch (cause) {
      setLeads(null);
      setError(`The status change could not be confirmed. ${errorMessage(cause)} Refresh before another action.`);
    } finally {
      setSavingId(null);
    }
  };

  const isLeads = view === 'leads';
  const records = isLeads ? filteredLeads : filteredBounces;
  const loaded = isLeads ? leads !== null : bounces !== null;

  return <Box component="section" aria-label={isLeads ? 'Website requests' : 'Email delivery'}>
    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={2} alignItems={{ sm: 'end' }}>
      <Box>
        <Typography sx={eyebrow}>Trovan company operations</Typography>
        <Typography component="h1" sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 40, md: 50 }, mt: .5 }}>
          {isLeads ? 'Website requests' : 'Email delivery'}
        </Typography>
        <Typography color="text.secondary">
          {isLeads ? 'Look up a website receipt or review legacy requests below.'
            : 'The latest 100 Postmark bounce events. Recipient addresses are not shown.'}
        </Typography>
      </Box>
      <Button variant="outlined" disabled={loading || Boolean(savingId)} onClick={() => void load()}>Refresh</Button>
    </Stack>
    <Divider sx={{ borderColor: '#D9DED7', my: 3 }} />
    {isLeads && <>
      <WebsiteReceiptLookup />
      <Divider sx={{ borderColor: '#D9DED7', my: 3 }} />
      <Typography component="h2" variant="h6" sx={{ mb: 1.5 }}>Legacy requests</Typography>
    </>}
    {error && <Alert role="alert" severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>{error}</Alert>}
    {notice && <Alert role="status" severity="success" sx={{ mb: 2 }} onClose={() => setNotice(null)}>{notice}</Alert>}
    <TextField label={isLeads ? 'Search loaded requests' : 'Search loaded bounce events'}
      value={query} onChange={(event) => setQuery(event.target.value)} size="small"
      sx={{ width: '100%', maxWidth: 440, mb: 2, bgcolor: 'white' }} />
    {loading && !loaded && <CircularProgress size={24} aria-label="Loading records" />}
    {!loading && !loaded && <Typography color="text.secondary">Records are unavailable. Try refreshing when the staff API is reachable.</Typography>}
    {loaded && records.length === 0 && <Typography color="text.secondary" sx={{ py: 3 }}>
      {query ? 'No loaded records match this search.' : 'No records to review.'}
    </Typography>}
    {isLeads ? filteredLeads.map((lead) => <Box key={lead.id} sx={{ borderBottom: '1px solid #D9DED7', py: 2.5 }}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" gap={2.5}>
        <Box sx={{ minWidth: 0 }}>
          <Typography sx={eyebrow}>{lead.requestType} · {formatTime(lead.createdAt)}</Typography>
          <Typography component="h2" fontSize={21} fontWeight={700} sx={{ mt: .7 }}>{lead.company}</Typography>
          <Typography>{lead.name} · <a href={`mailto:${lead.workEmail}`}>{lead.workEmail}</a></Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: .5 }}>
            Fleet: {lead.exactFleetSize ?? lead.fleetSize} · Email: {lead.notificationStatus}
          </Typography>
          {lead.notes && <Typography sx={{ mt: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{lead.notes}</Typography>}
        </Box>
        <TextField select size="small" label="Request status" value={lead.status}
          disabled={Boolean(savingId)} onChange={(event) => void changeStatus(lead, event.target.value as StaffLeadStatus)}
          inputProps={{ 'aria-label': `Status for ${lead.company}` }} sx={{ width: { xs: '100%', md: 170 }, flexShrink: 0, bgcolor: 'white' }}>
          {statuses.map((status) => <MenuItem key={status} value={status} sx={{ textTransform: 'capitalize' }}>{status}</MenuItem>)}
        </TextField>
      </Stack>
    </Box>) : filteredBounces.map((bounce) => <Box key={bounce.id} sx={{ borderBottom: '1px solid #D9DED7', py: 2.5 }}>
      <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1}>
        <Box sx={{ minWidth: 0 }}>
          <Typography component="h2" fontSize={20} fontWeight={700}>{bounce.bounceName || bounce.bounceType}</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
            Message {bounce.messageId}{bounce.leadId ? ` · Lead ${bounce.leadId}` : ''}
          </Typography>
        </Box>
        <Typography variant="body2" color="text.secondary">{formatTime(bounce.providerBouncedAt || bounce.createdAt)}</Typography>
      </Stack>
      <Typography variant="body2" sx={{ mt: .7, color: bounce.inactive ? '#AD4143' : '#456856' }}>
        {bounce.inactive ? 'Recipient marked inactive by Postmark' : 'Recipient not marked inactive'}
      </Typography>
    </Box>)}
  </Box>;
}
