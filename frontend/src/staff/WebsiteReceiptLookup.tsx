import { useRef, useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import { ApiError } from '../services/apiClient';
import { closeWebsiteLeadReceipt, getWebsiteLeadReceipt, type WebsiteLeadReceipt } from '../services/staffMarketing';

const receiptId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const notificationLabel = {
  pending: 'Not confirmed', sent: 'Accepted by email provider', failed: 'Rejected', skipped: 'Not sent',
};
function lookupError(cause: unknown) {
  if (cause instanceof ApiError && cause.status === 404) return 'No website receipt matches that ID.';
  if (cause instanceof ApiError && [401, 403].includes(cause.status)) return 'This session is not approved for Trovan Staff access.';
  return 'Website receipts are unavailable. Legacy requests below are separate.';
}

export default function WebsiteReceiptLookup() {
  const [value, setValue] = useState('');
  const [receipt, setReceipt] = useState<WebsiteLeadReceipt | null>(null);
  const [message, setMessage] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const inFlight = useRef(false);

  const lookup = async () => {
    if (inFlight.current) return;
    const id = value.trim().toLowerCase();
    setMessage('');
    setConfirmed(false);
    setReceipt(null);
    if (!receiptId.test(id)) {
      setMessage('Enter a full website receipt ID.');
      return;
    }
    inFlight.current = true;
    setBusy(true);
    try {
      const result = (await getWebsiteLeadReceipt(id)).receipt;
      if (result.id !== id || result.source !== 'website') throw new Error('Unexpected receipt');
      setReceipt(result);
    } catch (cause) { setMessage(lookupError(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  };

  const close = async () => {
    if (!receipt || receipt.status === 'closed' || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setConfirm(false);
    setMessage('');
    setConfirmed(false);
    try {
      await closeWebsiteLeadReceipt(receipt.id, receipt.updatedAt);
      const result = (await getWebsiteLeadReceipt(receipt.id)).receipt;
      if (result.id !== receipt.id || result.source !== 'website' || result.status !== 'closed') {
        throw new Error('Unconfirmed close');
      }
      setReceipt(result);
      setConfirmed(true);
    } catch {
      setReceipt(null);
      setMessage('The close could not be confirmed. Look up the same receipt before trying again.');
    } finally { inFlight.current = false; setBusy(false); }
  };

  return <Box component="section" aria-labelledby="website-receipts-title" sx={{ mb: 3 }}>
    <Typography id="website-receipts-title" component="h2" variant="h6">Website receipts</Typography>
    <Typography color="text.secondary" sx={{ mb: 1.5 }}>
      Look up the exact ID from website intake. This does not search the legacy request list.
    </Typography>
    <Stack component="form" gap={1} direction={{ xs: 'column', sm: 'row' }} alignItems={{ sm: 'center' }}
      onSubmit={(event) => { event.preventDefault(); void lookup(); }}>
      <TextField label="Website receipt ID" size="small" value={value} disabled={busy}
        inputProps={{ maxLength: 64, autoCapitalize: 'none', spellCheck: false }}
        onChange={(event) => { setValue(event.target.value); setReceipt(null); setMessage(''); setConfirmed(false); }}
        sx={{ width: '100%', maxWidth: 440, bgcolor: 'white' }} />
      <Button type="submit" variant="outlined" disabled={busy || !value.trim()}>Find receipt</Button>
    </Stack>
    {message && <Alert severity="warning" sx={{ mt: 1.5 }}>{message}</Alert>}
    {receipt && <Box sx={{ mt: 2 }}>
      <Typography component="h3" fontWeight={700}>{receipt.company}</Typography>
      <Typography sx={{ overflowWrap: 'anywhere' }}>{receipt.id}</Typography>
      <Typography color="text.secondary">{receipt.requestType} · Status: {receipt.status} · Email: {notificationLabel[receipt.notificationStatus]}</Typography>
      {receipt.status !== 'closed' && <Button onClick={() => setConfirm(true)} disabled={busy} sx={{ mt: 1 }}>Close website receipt</Button>}
      {confirmed && <Alert role="status" severity="success" sx={{ mt: 1.5 }}>Receipt is closed. Fresh readback confirmed.</Alert>}
    </Box>}
    <Dialog open={confirm} onClose={() => setConfirm(false)} aria-labelledby="close-website-receipt-title">
      <DialogTitle id="close-website-receipt-title">Close this website receipt?</DialogTitle>
      <DialogContent><Typography>This records the close and does not send an email.</Typography></DialogContent>
      <DialogActions>
        <Button autoFocus onClick={() => setConfirm(false)}>Cancel</Button>
        <Button variant="contained" onClick={() => void close()}>Confirm close</Button>
      </DialogActions>
    </Dialog>
  </Box>;
}
