import { useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, Box, Button, MenuItem, Stack, TextField, Typography } from '@mui/material';
import { SurfacePanel } from '../../components/SurfacePanel';
import JobSignaturePanel from './JobSignaturePanel';
import { ApiError } from '../../services/apiClient';
import { getSession } from '../../services/api.session';
import { isPreview } from '../../services/api.preview';
import { getErrorMessage, type JobRecord } from '../../services/api.types';
import { cargoDimensions, confirmCargo, createCargoProfile, dimensionKeys, isCargoLoad, isReviewableManifest,
  listCargoProfiles, sameCargo, sameManifest, type CargoDecision, type CargoDimension, type CargoLoad, type ReviewedPalletGroup } from '../../services/jobCargoApi';

type Mode = 'measured' | 'fleet_profile' | 'new_profile' | 'manifest';
type Props = { job: JobRecord; readJob: (id: string) => Promise<JobRecord | undefined> };
const formatLoad = (load: CargoLoad) =>
  `${load.palletCount} ${load.palletCount === 1 ? 'pallet' : 'pallets'} · ${load.palletLengthIn} × ${load.palletWidthIn} × ${load.palletHeightIn} in each · ${load.palletWeightLb} lb each · ${load.stackable ? 'Stackable' : 'Do not stack'}`;

function ManifestGroups({ groups }: { groups: ReviewedPalletGroup[] }) {
  const tags = (values?: string[] | null) => values == null ? 'Not specified' : values.length ? values.join(', ') : 'None listed';
  return <Stack component="ol" aria-label="Saved pallet groups" spacing={1.25} sx={{ pl: 3, m: 0, overflowWrap: 'anywhere' }}>
    {groups.map((g, index) => <Box component="li" key={index}>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>{g.label?.trim() || g.id?.trim() || `Pallet group ${index + 1}`}</Typography>
      <Typography variant="body2">{g.quantity} {g.quantity === 1 ? 'pallet' : 'pallets'} · {g.lengthIn} × {g.widthIn} × {g.heightIn} in (L × W × H) · {g.weightLb} lb each</Typography>
      <Typography variant="body2">Stacking: {g.stackable ? 'Stackable' : 'Do not stack'} · Maximum levels: {g.maxStackLevels ?? 'Not specified'}</Typography>
      <Typography variant="body2">Fragile: {g.fragile == null ? 'Not specified' : g.fragile ? 'Yes' : 'No'} · Rotation: {g.rotationAllowed == null ? 'Not specified' : g.rotationAllowed ? 'Allowed' : 'Not allowed'}</Typography>
      <Typography variant="body2">Compatibility tags: {tags(g.compatibilityTags)} · Incompatible with: {tags(g.incompatibleWithTags)}</Typography>
    </Box>)}
  </Stack>;
}

// The submit control is disabled and removed after readback. Keep Escape in
// the dialog before the modal's periodic focus check, without taking focus
// from someone who moved to another control while the request was pending.
function focusCargoResult(result: HTMLDivElement | null) {
  if (!result) return;
  const { activeElement, body } = result.ownerDocument;
  if (activeElement === body || activeElement?.contains(result)) {
    result.focus({ preventScroll: true });
  }
}

export default function JobCargoPanel({ job, readJob }: Props) {
  const preview = isPreview();
  const auth = useQuery({ queryKey: ['cargo-session'], queryFn: getSession, enabled: !preview, retry: false });
  const user = auth.isSuccess ? auth.data.user : undefined;
  const roles = (Array.isArray(user?.roles) ? user.roles : [user?.role]).map(r => String(r).toUpperCase());
  const admin = roles.includes('OWNER') || roles.includes('ADMIN');
  const canConfirm = admin || roles.includes('DISPATCHER');
  const editable = !preview && canConfirm && ['pending', 'unscheduled'].includes(job.status || '') && !job.assignedRouteId &&
    Number.isSafeInteger(job.revision) && (job.revision ?? 0) > 0;
  const [mode, setMode] = useState<Mode | null>(null);
  const [revision, setRevision] = useState<number>();
  const [values, setValues] = useState<Partial<Record<CargoDimension, string>>>({});
  const [stacking, setStacking] = useState('');
  const [profileName, setProfileName] = useState('');
  const [profileId, setProfileId] = useState('');
  const [manifest, setManifest] = useState<ReviewedPalletGroup[] | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState('');
  const [review, setReview] = useState<'job' | 'profiles' | null>(null);
  const [notice, setNotice] = useState('');
  const profiles = useQuery({ queryKey: ['approved-cargo-profiles', user?.organizationId, user?.id], queryFn: listCargoProfiles,
    enabled: editable && mode === 'fleet_profile', retry: false });
  const selected = profiles.isSuccess && !profiles.isFetching ? profiles.data.find(p => p.id === profileId) : undefined;
  const measured = Object.fromEntries([...dimensionKeys.map(k => [k, Number(values[k])]),
    ['stackable', stacking === '' ? undefined : stacking === 'yes']]);
  const measurementsValid = isCargoLoad(measured);
  const savedLoad = job.routingRequirements?.load;
  const groups = savedLoad?.palletGroups;
  const hasGroups = groups != null && (!Array.isArray(groups) || groups.length > 0);
  const validGroups = isReviewableManifest(groups) ? groups : null;
  // Even identical dimensions can hide different handling restrictions. Keep a
  // multi-group manifest on the per-group review path.
  const uniformAllowed = !hasGroups || validGroups?.length === 1;
  const hasEvidence = mode === 'manifest' ? Boolean(manifest && revision === job.revision && sameManifest(groups, manifest)) :
    mode === 'fleet_profile' ? Boolean(uniformAllowed && selected) :
    measurementsValid && (mode === 'new_profile' ? admin && Boolean(profileName.trim()) : uniformAllowed);

  function begin(next: Mode | null) {
    if (busy.current) return;
    setRevision(job.revision); setMode(next); setValues({}); setStacking(''); setProfileName('');
    setManifest(next === 'manifest' ? validGroups : null);
    setProfileId(''); setError(''); setNotice(''); setReview(null);
  }

  async function reload() {
    if (busy.current) return;
    busy.current = true; setPending(true);
    try {
      if (review === 'profiles') {
        const result = await profiles.refetch();
        if (!result.isSuccess) throw new Error('The fleet profile list is still unavailable.');
        setMode('fleet_profile'); setProfileId(''); setNotice('Review the fleet list before approving another profile.');
      } else {
        const current = await readJob(job.id);
        if (!current || !Number.isSafeInteger(current.revision)) throw new Error('Could not read this job. Reopen the Jobs queue and check again.');
        setMode(null); setNotice('Latest job loaded. Review its cargo status before making another change.');
      }
      setReview(null); setError('');
    } catch (err) { setError(getErrorMessage(err, 'Could not refresh. Please try again.')); }
    finally { busy.current = false; setPending(false); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!editable || !mode || busy.current || review || revision === undefined || !hasEvidence) return;
    busy.current = true; setPending(true); setError(''); setNotice('');
    let acknowledged = false;
    try {
      if (mode === 'new_profile' && admin && measurementsValid) {
        const receipt = await createCargoProfile(profileName.trim(), measured);
        acknowledged = true;
        const result = await profiles.refetch();
        if (!result.isSuccess || !result.data.some(p => p.id === receipt.id && p.name === receipt.name && sameCargo(p.load, receipt.load)))
          throw new Error('The fresh fleet list did not confirm the saved profile.');
        setMode('fleet_profile'); setProfileId(receipt.id);
        setNotice('Fleet profile approved. Confirm separately to use it for this job.');
      } else {
        const load = mode === 'fleet_profile' ? selected?.load : measurementsValid ? measured : undefined;
        let decision: CargoDecision;
        if (mode === 'manifest' && manifest) decision = { source: 'manifest' };
        else if (mode === 'fleet_profile' && load && uniformAllowed) decision = { source: 'fleet_profile', profileId };
        else if (mode === 'measured' && load && uniformAllowed) decision = { source: 'measured', load };
        else return;
        const savedRevision = await confirmCargo(job.id, revision, decision);
        acknowledged = true;
        const current = await readJob(job.id);
        if (!current || !current.cargoVerified || current.revision !== savedRevision ||
          !(decision.source === 'manifest' && manifest ? sameManifest(current.routingRequirements?.load?.palletGroups, manifest) :
            load && sameCargo(current.routingRequirements?.load, load))) throw new Error('A fresh Jobs read did not match the cargo confirmation receipt.');
        setMode(null); setNotice('Confirmed cargo was read back from Jobs. All other release checks still apply.');
      }
    } catch (err) {
      const explicitRejection = err instanceof ApiError && [400, 401, 403, 404, 409, 422, 429].includes(err.status);
      const conflict = err instanceof ApiError && err.status === 409;
      if (acknowledged || !explicitRejection || conflict) {
        setReview(mode === 'new_profile' ? 'profiles' : 'job');
        setError(conflict ? `${getErrorMessage(err, 'Record changed.')} Refresh and review before trying again.` :
          `Result not verified. ${getErrorMessage(err, 'The write may already have been saved.')} Refresh before trying again.`);
      } else setError(getErrorMessage(err, 'Cargo was not saved.'));
    } finally { busy.current = false; setPending(false); }
  }

  return <><SurfacePanel variant="muted" padding={1}>
    <Stack spacing={1} component="section" aria-label="Cargo confirmation">
      <Typography variant="subtitle2" component="h3">Cargo confirmation</Typography>
      <Typography variant="body2">{preview ? 'Preview only — cargo cannot be confirmed here.' :
        review === 'job' ? 'Cargo change has not been verified. Review the current job before relying on it.' :
        job.cargoVerified ? 'Cargo confirmed for this job. This does not release it for dispatch.' :
          'Cargo not confirmed. Draft planning is available; release requires verified cargo.'}</Typography>
      {!preview && review !== 'job' && job.cargoVerified && mode !== 'manifest' && (validGroups ? <ManifestGroups groups={validGroups} /> :
        !hasGroups && isCargoLoad(savedLoad) && <Typography variant="body2">{formatLoad(savedLoad)}</Typography>)}
      {!preview && hasGroups && !validGroups && <Alert severity="warning">Saved pallet groups have incomplete or unsupported details. Correct the manifest before confirming cargo.</Alert>}
      {error && <Alert severity="error">{error}</Alert>}
      {notice && <Alert severity="info" role="status" tabIndex={-1} ref={mode === null ? focusCargoResult : undefined}>{notice}</Alert>}
      {review ? <Button variant="outlined" disabled={pending} onClick={() => void reload()}>
        {pending ? 'Refreshing…' : review === 'job' ? 'Refresh this job' : 'Refresh fleet profiles'}
      </Button> : editable && !mode ? <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} flexWrap="wrap" useFlexGap>
        {validGroups && <Button variant="outlined" onClick={() => begin('manifest')}>Review pallet groups</Button>}
        {uniformAllowed && <><Button variant="outlined" onClick={() => begin('measured')}>Enter measured cargo</Button>
        <Button variant="outlined" onClick={() => begin('fleet_profile')}>Use an approved fleet profile</Button></>}
      </Stack> : null}
      {!preview && auth.isError && <Alert severity="warning" action={<Button onClick={() => void auth.refetch()}>Retry</Button>}>Could not verify cargo permissions.</Alert>}
      {!preview && canConfirm && !editable && <Typography variant="caption">Changes require a pending or unscheduled job with no assigned route and a saved revision.</Typography>}
      {editable && mode && !review && <Stack component="form" spacing={1.5} onSubmit={submit} aria-busy={pending}>
        {mode === 'manifest' && manifest ? <>
          <Typography variant="body2">Check every saved group against the actual load. Confirm only if the measurements and handling restrictions match.</Typography>
          <ManifestGroups groups={manifest} />
          {!hasEvidence && <Alert severity="warning">The job changed. Cancel and review the latest saved groups.</Alert>}
        </> : mode === 'fleet_profile' ? <>
          <Typography variant="body2">Choose a fleet-approved load that matches every pallet on this job.</Typography>
          {profiles.isFetching ? <Typography role="status">Loading fleet profiles…</Typography> :
            profiles.isError ? <Alert severity="error" action={<Button type="button" onClick={() => void profiles.refetch()}>Retry profiles</Button>}>Could not load approved fleet profiles.</Alert> :
            profiles.data?.length ? <TextField select size="small" fullWidth label="Approved fleet profile" value={profileId}
              disabled={pending} onChange={e => setProfileId(e.target.value)} SelectProps={{ MenuProps: { className: 'jobs-menu' } }}>
              {profiles.data.map(p => <MenuItem key={p.id} value={p.id}>{p.name}</MenuItem>)}
            </TextField> : <Typography variant="body2">No approved profiles yet. Use measured cargo or ask a fleet administrator to approve a profile.</Typography>}
          {selected && <Typography variant="body2">{formatLoad(selected.load)}</Typography>}
          {admin && <Button type="button" disabled={pending} onClick={() => begin('new_profile')}>Create a fleet profile</Button>}
        </> : <>
          <Typography variant="body2">{mode === 'new_profile' ?
            'Approve a reusable load for this fleet. This does not confirm cargo for any job.' :
            'Enter actual measurements for identical pallets. Do not enter estimates or average mixed loads.'}</Typography>
          {mode === 'new_profile' && <TextField label="Fleet profile name" size="small" required inputProps={{ maxLength: 100 }} value={profileName}
            disabled={pending} onChange={e => setProfileName(e.target.value)} />}
          <Box sx={{ display: 'grid', gap: 1.25, gridTemplateColumns: { xs: '1fr', sm: 'repeat(3,minmax(0,1fr))' } }}>
            {dimensionKeys.map(k => <TextField key={k} label={cargoDimensions[k]} size="small" required type="number"
              inputProps={{ step: k === 'palletCount' ? 1 : 'any' }} disabled={pending} value={values[k] ?? ''}
              onChange={e => setValues(old => ({ ...old, [k]: e.target.value }))} />)}
            <TextField select required label="Stacking" size="small" disabled={pending} value={stacking}
              SelectProps={{ MenuProps: { className: 'jobs-menu' } }} onChange={e => setStacking(e.target.value)}>
              <MenuItem value="no">Do not stack</MenuItem><MenuItem value="yes">Stackable</MenuItem>
            </TextField>
          </Box>
        </>}
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          <Button type="submit" variant="contained" disabled={!hasEvidence || pending}>{pending ? 'Saving and checking…' :
            mode === 'new_profile' ? 'Approve fleet profile' : mode === 'manifest' ? 'Confirm reviewed pallet groups' :
              mode === 'fleet_profile' ? 'Confirm cargo from profile' : 'Confirm measured cargo'}</Button>
          <Button type="button" disabled={pending} onClick={() => begin(null)}>Cancel cargo edit</Button>
        </Stack>
      </Stack>}
    </Stack>
  </SurfacePanel>
    {!preview && <JobSignaturePanel key={job.id} job={job} readJob={readJob} editable={editable && !mode && !pending} />}
  </>;
}
