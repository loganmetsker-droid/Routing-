import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Skeleton,
  Stack, TextField, Typography } from '@mui/material';
import { ApiError } from '../services/apiClient';
import { confirmsPilotTermReadback, getStaffPilotTerms, parsePilotTermTime, parsePilotTermUsd,
  recordStaffPilotTerm, validPilotTermHash, validPilotTermReference,
  type StaffPilotTermInput, type StaffPilotTermsSnapshot } from '../services/staffPilotTerms';

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const usd = (cents: number) => money.format(cents / 100);
const shownTime = (value: string) => time.format(new Date(value));
const actionSx = {
  textTransform: 'none', fontWeight: 700,
  '&.MuiButton-outlined:not(.Mui-disabled)': { color: '#286847', borderColor: '#86A999' },
  '&.MuiButton-outlined:hover': { bgcolor: '#EDF5EF', borderColor: '#286847' },
  '&.MuiButton-contained:not(.Mui-disabled)': { backgroundColor: '#286847', boxShadow: 'none' },
  '&.MuiButton-contained:hover': { backgroundColor: '#20583B', boxShadow: 'none' },
  '&.Mui-focusVisible': { outline: '2px solid #286847', outlineOffset: '3px' },
} as const;

type Draft = Pick<StaffPilotTermInput, 'kind' | 'effectiveAt' | 'documentReference' | 'documentSha256'> & {
  base: string;
  discount: string;
};

function validTimeForAppend(effectiveAt: string, snapshot: StaffPilotTermsSnapshot): boolean {
  const instant = parsePilotTermTime(effectiveAt);
  return Number.isFinite(instant) && (!snapshot.latest || instant > parsePilotTermTime(snapshot.latest.effectiveAt));
}

function prepareInput(draft: Draft, snapshot: StaffPilotTermsSnapshot): StaffPilotTermInput | null {
  const documentReference = draft.documentReference.trim();
  if (!validTimeForAppend(draft.effectiveAt, snapshot) || !validPilotTermReference(documentReference) ||
      !validPilotTermHash(draft.documentSha256)) return null;
  const terminating = draft.kind === 'terminated';
  if (terminating && snapshot.latest?.kind !== 'contract') return null;
  const base = terminating ? 0 : parsePilotTermUsd(draft.base);
  const discount = terminating ? 0 : parsePilotTermUsd(draft.discount);
  if (base === null || discount === null || (!terminating && discount >= base)) return null;
  return { kind: draft.kind, effectiveAt: draft.effectiveAt, documentReference,
    documentSha256: draft.documentSha256, monthlyBaseCents: base, recurringDiscountCents: discount,
    expectedPreviousEventId: snapshot.latest?.id ?? null };
}

function loadMessage(error: unknown) {
  if (error instanceof ApiError && error.status === 403) return 'This staff login is not approved to review signed terms.';
  if (error instanceof ApiError && error.status === 401) return 'Your staff login expired. Sign in again to review terms.';
  return 'Signed terms are unavailable. Load them again to check your access and the ledger.';
}

export default function StaffPilotTermsControls({ organizationId, organizationName }: {
  organizationId: string;
  organizationName: string;
}) {
  const titleId = useId();
  const reviewHeading = useRef<HTMLHeadingElement | null>(null);
  const timeField = useRef<HTMLInputElement | null>(null);
  const inFlight = useRef(false);
  const [snapshot, setSnapshot] = useState<StaffPilotTermsSnapshot | null>(null);
  const [working, setWorking] = useState<'load' | 'save' | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [review, setReview] = useState<StaffPilotTermInput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (review) reviewHeading.current?.focus();
  }, [review]);

  const load = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWorking('load');
    setSnapshot(null);
    setError(null);
    setNotice(null);
    try { setSnapshot(await getStaffPilotTerms(organizationId)); }
    catch (cause) { setError(loadMessage(cause)); }
    finally { setWorking(null); inFlight.current = false; }
  };

  const begin = (kind: Draft['kind']) => {
    if (!snapshot || inFlight.current) return;
    setError(null);
    setNotice(null);
    setReview(null);
    setDraft({ kind, effectiveAt: '', documentReference: '', documentSha256: '', base: '', discount: '' });
  };
  const revise = (field: Exclude<keyof Draft, 'kind'>, value: string) =>
    setDraft((current) => current && { ...current, [field]: value });
  const dismiss = () => {
    if (inFlight.current) return;
    setDraft(null);
    setReview(null);
  };
  const submit = async () => {
    if (!snapshot || !review || inFlight.current || (snapshot.latest?.id ?? null) !== review.expectedPreviousEventId) return;
    inFlight.current = true;
    setWorking('save');
    setError(null);
    setNotice(null);
    try {
      const id = await recordStaffPilotTerm(organizationId, review);
      const fresh = await getStaffPilotTerms(organizationId);
      if (!confirmsPilotTermReadback(fresh, id, review)) throw new Error('Readback did not match the submitted terms');
      setSnapshot(fresh);
      setNotice(fresh.latest?.id === fresh.effective?.id
        ? 'Signed terms saved and verified.' : 'Scheduled terms saved and verified.');
    } catch (cause) {
      setSnapshot(null);
      setError(cause instanceof ApiError && cause.status === 409
        ? 'Terms changed. Load signed terms again before making another entry.'
        : 'The save could not be confirmed. Load signed terms to check the ledger before trying again.');
    } finally {
      setDraft(null);
      setReview(null);
      setWorking(null);
      inFlight.current = false;
    }
  };

  const proposed = snapshot && draft ? prepareInput(draft, snapshot) : null;
  const scheduled = snapshot?.latest && snapshot.latest.id !== snapshot.effective?.id ? snapshot.latest : null;
  const current = snapshot?.effective;
  const terminating = draft?.kind === 'terminated';
  const timeError = Boolean(draft?.effectiveAt && snapshot && !validTimeForAppend(draft.effectiveAt, snapshot));
  const reviewFields = review ? [
    ['Effective time', review.effectiveAt],
    ['Signed document reference', review.documentReference],
    ['Document SHA-256', review.documentSha256],
    ...(review.kind === 'contract' ? [
      ['Monthly base', usd(review.monthlyBaseCents)],
      ['Recurring discount', usd(review.recurringDiscountCents)],
      ['Net monthly terms', usd(review.monthlyBaseCents - review.recurringDiscountCents)],
    ] : [['Event', 'Termination of contracted terms']]),
  ] : [];

  return <Box component="section" aria-label="Signed pilot terms" sx={{ mt: 5, pt: 3, borderTop: '1px solid #D9DED7' }}>
    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ xs: 'flex-start', sm: 'center' }} gap={2}>
      <Box>
        <Typography variant="h6" component="h2" fontWeight={700}>Signed pilot terms</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ maxWidth: '66ch' }}>
          Record approved signed terms for contracted revenue. This does not charge the customer or change service access.
        </Typography>
      </Box>
      <Button variant="outlined" sx={actionSx} onClick={() => void load()} disabled={Boolean(working)}>
        {snapshot ? 'Refresh signed terms' : 'Load signed terms'}
      </Button>
    </Stack>
    {working === 'load' && <Box role="status" sx={{ mt: 2 }}>
      <Typography variant="body2" color="text.secondary">Loading signed terms…</Typography>
      <Skeleton width={200} />
    </Box>}
    {error && <Alert severity="warning" sx={{ mt: 2 }}>{error}</Alert>}
    {notice && <Alert severity="success" role="status" sx={{ mt: 2 }}>{notice}</Alert>}
    {snapshot && <Box sx={{ mt: 2 }}>
      <Typography fontWeight={700} sx={{ fontVariantNumeric: 'tabular-nums' }}>
        {current?.kind === 'contract' ? `${usd(current.monthlyBaseCents - current.recurringDiscountCents)} / month`
          : current?.kind === 'terminated' ? 'Contract terms ended.'
            : scheduled ? 'No signed terms are effective yet.' : 'No signed terms recorded.'}
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
        {current ? `Effective ${shownTime(current.effectiveAt)} · ${current.documentReference}` : `Checked ${shownTime(snapshot.asOf)}`}
      </Typography>
      {scheduled && <Box sx={{ mt: 2 }}>
        <Typography fontWeight={700}>{scheduled.kind === 'terminated' ? 'Scheduled termination' : 'Scheduled signed terms'}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
          Effective {shownTime(scheduled.effectiveAt)} · {scheduled.documentReference}
          {scheduled.kind === 'contract' ? ` · ${usd(scheduled.monthlyBaseCents - scheduled.recurringDiscountCents)} / month` : ''}
        </Typography>
      </Box>}
      <Stack direction="row" gap={1} flexWrap="wrap" sx={{ mt: 2 }}>
        <Button variant="outlined" sx={actionSx} onClick={() => begin('contract')} disabled={Boolean(working)}>Record signed terms</Button>
        {snapshot.latest?.kind === 'contract' &&
          <Button sx={actionSx} onClick={() => begin('terminated')} disabled={Boolean(working)}>Record signed termination</Button>}
      </Stack>
    </Box>}
    <Dialog open={Boolean(draft)} onClose={(_event, reason) => { if (reason !== 'backdropClick') dismiss(); }}
      TransitionProps={{ onEntered: () => {
        // The focus trap may land on the dialog itself. Do not pull a user
        // back to the first input if they already moved during the animation.
        const input = timeField.current;
        const active = input?.ownerDocument.activeElement;
        if (input && (!active || active.contains(input))) input.focus();
      } }}
      aria-labelledby={titleId} disableEscapeKeyDown={working === 'save'} fullWidth maxWidth="sm">
      <DialogTitle id={titleId}>{terminating ? 'Record signed termination' : 'Record signed terms'}</DialogTitle>
      <DialogContent dividers>
        {review ? <>
          <Typography component="h3" tabIndex={-1} ref={reviewHeading} fontWeight={700}
            sx={{ overflowWrap: 'anywhere' }}>Review for {organizationName}</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            Confirm only after checking the signed document in the approved source. This adds a permanent ledger entry.
          </Typography>
          <Box component="dl" sx={{ my: 2 }}>
            {reviewFields.map(([label, value]) => <Box key={label} sx={{
              display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'minmax(9rem, 1fr) minmax(0, 2fr)' },
              columnGap: 2, py: 1, borderBottom: '1px solid #D9DED7',
            }}>
              <Typography component="dt" variant="body2" fontWeight={700}>{label}</Typography>
              <Typography component="dd" variant="body2" sx={{ m: 0, overflowWrap: 'anywhere',
                fontVariantNumeric: 'tabular-nums' }}>{value}</Typography>
            </Box>)}
          </Box>
          <Typography variant="body2" color="text.secondary">
            {terminating ? 'This does not cancel a Stripe subscription or pause customer access.'
              : 'These are contracted terms, not an invoice or a payment receipt.'}
          </Typography>
        </> : <>
          <Typography variant="body2" sx={{ mb: 2, overflowWrap: 'anywhere' }}>
            For <strong>{organizationName}</strong>. Enter the evidence reference only; do not paste the signed document, payment details, or credentials.
          </Typography>
          <Stack spacing={2}>
            <TextField label="Effective time with timezone" inputRef={timeField} autoFocus value={draft?.effectiveAt ?? ''}
              error={timeError}
              helperText={timeError ? (snapshot?.latest ? 'Enter a valid time after the latest signed entry.' : 'Enter a valid date, time, and timezone.')
                : 'Copy the signed effective time, e.g. 2026-12-01T09:00:00-06:00.'}
              onChange={(event) => revise('effectiveAt', event.target.value)} />
            <TextField label="Signed document reference" value={draft?.documentReference ?? ''} inputProps={{ maxLength: 200 }}
              helperText="Use the reference from your approved document system."
              onChange={(event) => revise('documentReference', event.target.value)} />
            <TextField label="Document SHA-256" value={draft?.documentSha256 ?? ''} inputProps={{ maxLength: 64, spellCheck: false }}
              helperText="64 lowercase hexadecimal characters from the signed document."
              onChange={(event) => revise('documentSha256', event.target.value)} />
            {!terminating && <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField label="Monthly base (USD)" fullWidth value={draft?.base ?? ''} inputProps={{ inputMode: 'decimal', maxLength: 11 }}
                helperText="Recurring base only, excluding tax and one-time fees."
                onChange={(event) => revise('base', event.target.value)} />
              <TextField label="Recurring discount (USD)" fullWidth value={draft?.discount ?? ''} inputProps={{ inputMode: 'decimal', maxLength: 11 }}
                error={Boolean(draft?.discount && (parsePilotTermUsd(draft.discount) === null ||
                  (draft.base && (parsePilotTermUsd(draft.discount) ?? 0) >= (parsePilotTermUsd(draft.base) ?? Infinity))))}
                helperText="Less than the base. Enter 0 if there is no recurring discount."
                onChange={(event) => revise('discount', event.target.value)} />
            </Stack>}
          </Stack>
        </>}
      </DialogContent>
      <DialogActions sx={{ px: 3, py: 2, flexWrap: 'wrap', rowGap: 1 }}>
        <Button sx={actionSx} disabled={working === 'save'} onClick={dismiss}>Cancel</Button>
        {review ? <>
          <Button sx={actionSx} disabled={working === 'save'} onClick={() => setReview(null)}>Back to edit</Button>
          <Button variant="contained" sx={actionSx} disabled={working === 'save'} onClick={() => void submit()}>
            {working === 'save' ? 'Verifying…' : terminating ? 'Confirm signed termination' : 'Confirm signed terms'}
          </Button>
        </> : <Button variant="contained" sx={actionSx} disabled={!proposed}
          onClick={() => { if (proposed) setReview(proposed); }}>Review terms</Button>}
      </DialogActions>
    </Dialog>
  </Box>;
}
