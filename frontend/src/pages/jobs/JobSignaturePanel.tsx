import { useRef, useState } from 'react';
import { Alert, Button, Stack, TextField, Typography } from '@mui/material';
import { unwrapApiData } from '@shared/contracts';
import { apiFetch } from '../../services/api.session';
import { isRecord, type JobRecord } from '../../services/api.types';

type Props = { job: JobRecord; editable: boolean; readJob: (id: string) => Promise<JobRecord | undefined> };
type Draft = { revision?: number; delivery: string; pickup: string };
const label = (v?: boolean) => v === undefined ? 'Not reviewed' : v ? 'Required' : 'Not required';

export default function JobSignaturePanel({ job, editable, readJob }: Props) {
  const [draft, setDraft] = useState<Draft>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [verified, setVerified] = useState<string>();
  const busy = useRef(false);
  const policy = job.signaturePolicy;
  const fields: ('pickup' | 'delivery')[] = job.pickupAddress ? ['pickup', 'delivery'] : ['delivery'];
  const saved = { revision: job.revision, pickup: String(policy?.pickup ?? ''), delivery: String(policy?.delivery ?? '') };
  const selection = draft ?? saved;
  const stale = draft && draft.revision !== job.revision;
  const ready = editable && !error && !stale && fields.every(k => selection[k] !== '') && fields.some(k => selection[k] !== saved[k]);
  async function save() {
    if (!ready || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(false);
    setVerified(undefined);
    try {
      const delivery = selection.delivery === 'true';
      const pickup = job.pickupAddress ? selection.pickup === 'true' : undefined;
      const response = await apiFetch('/api/jobs/' + encodeURIComponent(job.id) + '/signature-policy', {
        method: 'POST', body: JSON.stringify({ expectedRevision: selection.revision, delivery, pickup }),
      });
      const data = unwrapApiData<unknown>(await response.json());
      if (!response.ok || !isRecord(data) || !isRecord(data.job) || data.job.id !== job.id ||
          !isRecord(data.job.signaturePolicy) || !data.job.signaturePolicy.id) throw new Error();
      const current = await readJob(job.id);
      const receipt = current?.signaturePolicy;
      if (!receipt || current?.id !== job.id || current.revision !== data.job.revision ||
          receipt.id !== data.job.signaturePolicy.id || receipt.delivery !== delivery || receipt.pickup !== pickup) throw new Error();
      setVerified(receipt.id);
      setDraft(undefined);
    } catch {
      setError(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return <Stack component="section" aria-label="Stop signatures" spacing={1.5} sx={{ py: 1 }}>
    <Typography variant="subtitle2">Stop signatures</Typography>
    {editable && <Typography variant="body2">Choose for each stop before publishing. Changes require a new route plan.</Typography>}
    {fields.map(k => {
      const title = k === 'pickup' ? 'Pickup signature' : 'Delivery signature';
      return editable ? <TextField key={k} select size="small" label={title} value={selection[k]}
        SelectProps={{ native: true }} InputLabelProps={{ shrink: true }} inputProps={{ 'aria-label': title }}
        disabled={pending || error || Boolean(stale)} onChange={e => {
          setDraft({ ...selection, [k]: e.target.value }); setError(false); setVerified(undefined);
        }}>
        <option value="" disabled>Choose…</option>
        <option value="true">Required</option>
        <option value="false">Not required</option>
      </TextField> : <Typography key={k} variant="body2">{title}: {label(policy?.[k])}</Typography>;
    })}
    {editable && <Button type="button" variant="outlined" disabled={!ready || pending} onClick={save}>
      {pending ? 'Checking signatures…' : 'Save signature requirements'}
    </Button>}
    {!pending && (error || stale) && <Alert severity="error">Could not verify these choices. Refresh Jobs and review the latest job before retrying.</Alert>}
    {verified && verified === policy?.id && <Alert severity="success" role="status">Signature requirements verified.</Alert>}
  </Stack>;
}
