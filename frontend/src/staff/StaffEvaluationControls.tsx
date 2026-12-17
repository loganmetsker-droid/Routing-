import { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent,
  DialogTitle, Divider, Stack, TextField, Typography } from '@mui/material';
import { ApiError } from '../services/apiClient';
import { getStaffOrganizationEvaluation, recordStaffEvaluation,
  type StaffEvaluationInput, type StaffOrganizationEvaluation } from '../services/staffRevenue';

type Draft = Pick<StaffEvaluationInput, 'kind' | 'effectiveAt' | 'approvalReference' | 'reason'> & {
  scheduledEndAt: string;
};

const explicitTime = (value: string) => /(Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
const readableTime = (value: string) => new Date(value).toLocaleString();
const plainText = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);

function validDraft(draft: Draft, snapshot: StaffOrganizationEvaluation): boolean {
  const effective = Date.parse(draft.effectiveAt);
  const prior = snapshot.latest ? Date.parse(snapshot.latest.effectiveAt) : -Infinity;
  if (!explicitTime(draft.effectiveAt) || effective <= prior ||
    draft.approvalReference.trim().length < 3 || draft.approvalReference.trim().length > 200 ||
    !plainText(draft.approvalReference) || draft.reason.trim().length < 20 ||
    draft.reason.trim().length > 500 || !plainText(draft.reason)) return false;
  if (draft.kind === 'approved') return explicitTime(draft.scheduledEndAt) &&
    Date.parse(draft.scheduledEndAt) > effective;
  return snapshot.latest?.kind === 'approved' && snapshot.state === 'active';
}

export default function StaffEvaluationControls({ organizationId, organizationName }: {
  organizationId: string; organizationName: string;
}) {
  const [snapshot, setSnapshot] = useState<StaffOrganizationEvaluation | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setSnapshot(null);
    setDraft(null);
    setConfirmOpen(false);
    setError(null);
    setNotice(null);
    try { setSnapshot(await getStaffOrganizationEvaluation(organizationId)); }
    catch (cause) {
      setError(cause instanceof ApiError && cause.status === 503
        ? 'Approved evaluations are not enabled for this environment.'
        : cause instanceof ApiError && cause.status === 403
          ? 'This staff login is not approved to review evaluations.'
          : cause instanceof Error ? cause.message : 'Evaluation history could not be verified.');
    } finally { setLoading(false); }
  }, [organizationId]);

  useEffect(() => { void load(); }, [load]);

  const openDraft = (kind: Draft['kind']) => {
    if (!snapshot || busy) return;
    setError(null);
    setNotice(null);
    setConfirmOpen(false);
    setDraft({ kind, effectiveAt: new Date().toISOString(), scheduledEndAt: '',
      approvalReference: '', reason: '' });
  };

  const reviseDraft = (field: keyof Draft, value: string) => {
    setConfirmOpen(false);
    setDraft((current) => current && { ...current, [field]: value });
  };

  const submit = async () => {
    const current = snapshot;
    const proposed = draft;
    if (!current || !proposed || !confirmOpen || busy || !validDraft(proposed, current)) return;
    const input: StaffEvaluationInput = { kind: proposed.kind,
      effectiveAt: proposed.effectiveAt, scheduledEndAt: proposed.kind === 'approved'
        ? proposed.scheduledEndAt : null,
      approvalReference: proposed.approvalReference.trim(), reason: proposed.reason.trim(),
      expectedPreviousEventId: current.latest?.id ?? null };
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const written = await recordStaffEvaluation(organizationId, input);
      const fresh = await getStaffOrganizationEvaluation(organizationId);
      if (fresh.latest?.id !== written.id || fresh.latest.kind !== input.kind ||
        Date.parse(fresh.latest.effectiveAt) !== Date.parse(input.effectiveAt) ||
        (fresh.latest.scheduledEndAt === null ? null : Date.parse(fresh.latest.scheduledEndAt)) !==
          (input.scheduledEndAt === null ? null : Date.parse(input.scheduledEndAt)) ||
        fresh.latest.approvalReference !== input.approvalReference) {
        throw new Error('Fresh evaluation history did not confirm the change.');
      }
      setSnapshot(fresh);
      setNotice(input.kind === 'approved'
        ? 'Evaluation approval was saved and verified.' : 'Evaluation end was saved and verified.');
    } catch (cause) {
      setSnapshot(null);
      setError(`Evaluation change could not be confirmed. ${cause instanceof Error ? cause.message : 'Refresh before trying again.'}`);
    } finally {
      setBusy(false);
      setDraft(null);
      setConfirmOpen(false);
    }
  };

  return <Box component="section" aria-label="Approved evaluation for organization" sx={{ mt: 5, pt: 3, borderTop: '1px solid #D9DED7' }}>
    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={2} alignItems={{ sm: 'center' }}>
      <Box><Typography variant="h6" fontWeight={700}>Approved evaluation</Typography>
        <Typography variant="body2" color="text.secondary">Internal approval only. This does not charge the customer, change service access, or count as collected revenue.</Typography></Box>
      <Button variant="outlined" onClick={() => void load()} disabled={loading || busy}>Refresh evaluation</Button>
    </Stack>
    {loading && <CircularProgress size={20} aria-label="Loading evaluation history" sx={{ mt: 2 }} />}
    {error && <Alert severity="warning" role="alert" sx={{ mt: 2 }}>{error}</Alert>}
    {notice && <Alert severity="success" role="status" sx={{ mt: 2 }}>{notice}</Alert>}
    {snapshot && <Box sx={{ mt: 2 }}>
      <Typography fontWeight={700} sx={{ textTransform: 'capitalize' }}>Status: {snapshot.state}</Typography>
      <Typography variant="body2" color="text.secondary">Checked {readableTime(snapshot.asOf)} · {snapshot.latest
        ? `Latest event ${snapshot.latest.kind} effective ${readableTime(snapshot.latest.effectiveAt)}`
        : 'No approval recorded'}</Typography>
      {snapshot.latest && <><Typography variant="body2" sx={{ mt: 1 }}>Reference: {snapshot.latest.approvalReference}</Typography>
        {snapshot.latest.scheduledEndAt && <Typography variant="body2">Scheduled end: {readableTime(snapshot.latest.scheduledEndAt)}</Typography>}</>}
      <Stack direction="row" gap={1} flexWrap="wrap" sx={{ mt: 2 }}>
        <Button variant="outlined" onClick={() => openDraft('approved')}>Record approval</Button>
        {snapshot.state === 'active' && snapshot.latest?.kind === 'approved' &&
          <Button variant="outlined" color="warning" onClick={() => openDraft('ended')}>End evaluation</Button>}
      </Stack>
    </Box>}
    <Dialog open={Boolean(draft)} onClose={busy ? undefined : () => { setDraft(null); setConfirmOpen(false); }} fullWidth maxWidth="sm">
      <DialogTitle>{draft?.kind === 'ended' ? 'End approved evaluation?' : 'Record approved evaluation?'}</DialogTitle>
      <DialogContent>
        <Typography sx={{ mb: 2 }}>Target: <strong>{organizationName}</strong>. The decision, staff identity, reason, reference and effective time are audited. Billing and service access are unchanged.</Typography>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <TextField label="Effective time with timezone" value={draft?.effectiveAt ?? ''} autoFocus
            helperText="Use ISO 8601 with Z or an offset, for example 2026-10-28T18:00:00Z"
            onChange={(event) => reviseDraft('effectiveAt', event.target.value)} />
          {draft?.kind === 'approved' && <TextField label="Scheduled end with timezone" value={draft.scheduledEndAt}
            helperText="An explicit end after the effective time is required."
            onChange={(event) => reviseDraft('scheduledEndAt', event.target.value)} />}
          <TextField label="Approval or closure reference" value={draft?.approvalReference ?? ''} inputProps={{ maxLength: 200 }}
            onChange={(event) => reviseDraft('approvalReference', event.target.value)} />
          <TextField label="Decision reason" value={draft?.reason ?? ''} multiline minRows={3} inputProps={{ maxLength: 500 }}
            helperText="At least 20 characters, one paragraph; do not enter payment details or secrets."
            onChange={(event) => reviseDraft('reason', event.target.value)} />
        </Stack>
        {draft && snapshot && validDraft(draft, snapshot) && !confirmOpen &&
          <Button sx={{ mt: 2 }} onClick={() => setConfirmOpen(true)}>Review decision</Button>}
        {confirmOpen && draft && <Alert severity="warning" sx={{ mt: 2 }}>
          Confirm {draft.kind} for {organizationName}, effective {draft.effectiveAt}
          {draft.kind === 'approved' ? ` through ${draft.scheduledEndAt}` : ''}, reference {draft.approvalReference.trim()}.
        </Alert>}
      </DialogContent>
      <DialogActions><Button disabled={busy} onClick={() => { setDraft(null); setConfirmOpen(false); }}>Cancel</Button>
        <Button variant="contained" disabled={busy || !confirmOpen || !draft || !snapshot || !validDraft(draft, snapshot)}
          onClick={() => void submit()}>{busy ? 'Saving…' : 'Confirm evaluation decision'}</Button></DialogActions>
    </Dialog>
    <Divider sx={{ mt: 4, borderColor: '#D9DED7' }} />
  </Box>;
}
