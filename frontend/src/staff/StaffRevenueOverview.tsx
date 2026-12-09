import { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Divider, Stack, Typography } from '@mui/material';
import { ApiError } from '../services/apiClient';
import { getStaffInvoiceStatus, getStaffRevenueOverview, type StaffInvoiceFact,
  type StaffInvoiceStatus, type StaffRevenueOverview } from '../services/staffRevenue';

const money = (cents: number) => new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2,
}).format(cents / 100);
const exactMoney = (cents: number) => new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2,
}).format(cents / 100);

function InvoiceFact({ label, fact, dateLabel }: { label: string; fact: StaffInvoiceFact; dateLabel: string }) {
  return <Box sx={{ minWidth: 0 }}>
    <Typography variant="body2" fontWeight={700}>{label}</Typography>
    {fact.state === 'verified'
      ? <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
        {exactMoney(fact.amountCents)} · {fact.invoiceId}<br />
        {dateLabel} {new Date(fact.invoiceDate).toLocaleDateString()}
      </Typography>
      : <Typography variant="body2" color="text.secondary">
        {fact.state === 'unverified' ? 'Unverified' : 'No qualifying invoice'}
      </Typography>}
  </Box>;
}

function StaffInvoiceEvidence() {
  const [snapshot, setSnapshot] = useState<StaffInvoiceStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  async function load() {
    if (loading) return;
    setLoading(true);
    setSnapshot(null);
    setError(false);
    try { setSnapshot(await getStaffInvoiceStatus()); }
    catch { setError(true); }
    finally { setLoading(false); }
  }
  const unverifiedCount = (axis: 'paid' | 'pastDue') => snapshot?.state === 'available'
    ? snapshot.companies.filter((company) => company[axis].state === 'unverified').length : 0;
  return <Box component="section" aria-label="Company invoice evidence" sx={{ mt: 4 }}>
    <Divider sx={{ mb: 3, borderColor: '#D9DED7' }} />
    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'start' }} gap={2}>
      <Box>
        <Typography component="h2" variant="h6" fontWeight={700}>Company invoice evidence</Typography>
        <Typography color="text.secondary">A company can have both a verified payment and a different past-due invoice. Service access is separate.</Typography>
      </Box>
      <Button variant="outlined" aria-disabled={loading} onClick={() => void load()}
        sx={{ color: '#286847', borderColor: '#86A999', textTransform: 'none', fontWeight: 700, flexShrink: 0 }}>
        {snapshot?.state === 'available' ? 'Refresh invoice evidence' : 'Check invoice evidence'}
      </Button>
    </Stack>
    <Box aria-live="polite" sx={{ mt: 2 }}>
      {loading && <Typography variant="body2">Checking Stripe invoice evidence…</Typography>}
      {error && <Alert severity="warning">Invoice evidence could not be verified. Try again.</Alert>}
      {snapshot?.state === 'unavailable' && <Typography color="text.secondary">
        {snapshot.reason === 'invoice_check_in_progress' ? 'An invoice check is running. Try again shortly.'
          : 'Invoice counts are unavailable until Stripe evidence can be verified.'}
      </Typography>}
    </Box>
    {snapshot?.state === 'available' && <>
      <Typography variant="body2" color={snapshot.mode === 'test' ? 'error.main' : 'text.secondary'}>
        {snapshot.mode === 'test' ? 'Stripe test mode · not customer payments · ' : ''}
        Checked {new Date(snapshot.checkedAt).toLocaleString()}
      </Typography>
      <Stack direction={{ xs: 'column', sm: 'row' }} gap={{ xs: 1.5, sm: 4 }} sx={{ my: 2 }}>
        <Typography>Paid companies · <strong>{snapshot.paidCompanies} verified</strong> · {unverifiedCount('paid')} unverified</Typography>
        <Typography>Past-due companies · <strong>{snapshot.pastDueCompanies} verified</strong> · {unverifiedCount('pastDue')} unverified</Typography>
        <Typography>Companies with unverified evidence · <strong>{snapshot.unverifiedCompanies}</strong></Typography>
      </Stack>
      <Typography variant="body2" color="text.secondary">
        Paid: verified cash payment on a bound USD invoice created in the last {snapshot.paidWindowDays} days.
        Past due: a bound open USD invoice with a verified overdue balance.
      </Typography>
      {snapshot.companies.map((company) => <Box key={company.organizationId}
        sx={{ py: 1.75, borderBottom: '1px solid #D9DED7', display: 'grid',
          gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, minmax(0, 1fr))' }, gap: 1.5 }}>
        <Typography component="h3" fontWeight={700} sx={{ overflowWrap: 'anywhere' }}>{company.organizationName}</Typography>
        <InvoiceFact label="Paid" fact={company.paid} dateLabel="Created" />
        <InvoiceFact label="Past due" fact={company.pastDue} dateLabel="Due" />
      </Box>)}
    </>}
  </Box>;
}

export default function StaffRevenueOverviewPage() {
  const [snapshot, setSnapshot] = useState<StaffRevenueOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setSnapshot(null);
    setError(null);
    try { setSnapshot(await getStaffRevenueOverview()); }
    catch (cause) {
      setError(cause instanceof ApiError && cause.status === 503
        ? 'The signed-order ledger is not enabled. MRR and ARR cannot be shown yet.'
        : cause instanceof Error ? cause.message : 'Revenue data could not be verified.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return <Box component="section" aria-label="Company revenue overview">
    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={2} alignItems={{ sm: 'end' }}>
      <Box>
        <Typography sx={{ color: '#738078', fontSize: 11, fontWeight: 800, letterSpacing: '.16em', textTransform: 'uppercase' }}>Trovan company operations</Typography>
        <Typography component="h1" sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 40, md: 50 }, mt: .5 }}>Overview</Typography>
        <Typography color="text.secondary">Contracted run rate, separate from money collected.</Typography>
      </Box>
      <Button variant="outlined" onClick={() => void load()} disabled={loading}
        sx={{ color: '#286847', borderColor: '#86A999', textTransform: 'none', fontWeight: 700 }}>Refresh figures</Button>
    </Stack>
    <Divider sx={{ my: 3, borderColor: '#D9DED7' }} />
    {loading && <CircularProgress size={24} aria-label="Loading company revenue" />}
    {error && <Alert severity="warning" role="alert">{error}</Alert>}
    {snapshot && <>
      <Typography variant="body2" color="text.secondary">Approved signed-order terms · as of {new Date(snapshot.asOf).toLocaleString()}</Typography>
      <Stack direction={{ xs: 'column', md: 'row' }} gap={{ xs: 3, md: 7 }} sx={{ mt: 4, mb: 4 }}>
        <Box><Typography color="text.secondary">Contracted MRR</Typography>
          <Typography sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 40, md: 54 }, lineHeight: 1.2 }}>{money(snapshot.contractedMrrCents)}</Typography>
          <Typography variant="body2" color="text.secondary">Monthly recurring terms, not cash received</Typography></Box>
        <Box><Typography color="text.secondary">Contracted ARR</Typography>
          <Typography sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 40, md: 54 }, lineHeight: 1.2 }}>{money(snapshot.contractedArrCents)}</Typography>
          <Typography variant="body2" color="text.secondary">MRR × 12; not a revenue forecast</Typography></Box>
        <Box><Typography color="text.secondary">Contracted customers</Typography>
          <Typography sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 40, md: 54 }, lineHeight: 1.2 }}>{snapshot.contractedCustomers}</Typography>
          <Typography variant="body2" color="text.secondary">Effective USD pilot contracts</Typography></Box>
        <Box><Typography color="text.secondary">New contracted · 30 days</Typography>
          <Typography sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 40, md: 54 }, lineHeight: 1.2 }}>{snapshot.newContractedCustomers30d}</Typography>
          <Typography variant="body2" color="text.secondary">First effective USD order in the window</Typography></Box>
      </Stack>
      <Divider sx={{ my: 3, borderColor: '#D9DED7' }} />
      <Stack direction={{ xs: 'column', sm: 'row' }} gap={5}>
        <Box><Typography fontWeight={700}>Net collected recurring · last 30 days</Typography>
          {snapshot.collectedRecurring.state === 'available'
            ? <><Typography sx={{ fontFamily: 'Georgia, serif', fontSize: 34 }}>
              {exactMoney(snapshot.collectedRecurring.amountCents)}</Typography>
              <Typography color="text.secondary">Verified recurring payments less full refunds, excluding tax; not contracted MRR</Typography>
              {snapshot.collectedRecurring.mode === 'test' &&
                <Typography color="error.main">Stripe test mode — not actual customer collections</Typography>}</>
            : <Typography color="text.secondary">Unavailable until Stripe invoice-line and refund reconciliation is verified.</Typography>}
        </Box>
        <Box><Typography fontWeight={700}>Approved evaluations</Typography>
          {snapshot.approvedEvaluations.state === 'available'
            ? <><Typography sx={{ fontFamily: 'Georgia, serif', fontSize: 34 }}>
              {snapshot.approvedEvaluations.activeCount}</Typography>
              <Typography color="text.secondary">Active, manually approved · {snapshot.approvedEvaluations.newApproved30d} new approvals in 30 days</Typography></>
            : <Typography color="text.secondary">Unavailable until an approved evaluation source is recorded.</Typography>}
        </Box>
      </Stack>
      <StaffInvoiceEvidence />
    </>}
  </Box>;
}
