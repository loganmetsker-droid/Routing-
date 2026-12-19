import type { Job } from './entities/job.entity';
import type { JobStop } from './entities/job-stop.entity';
import { samePoint } from './current-job-stops';

type Input = { id: string; delivery: string; pickup?: string };
type Stop = { jobId: string; jobStopId: string };

// Route edits move existing stops, never recalculate their requirements from the new sequence.
export function transferSignatureInput(source: Record<string, unknown>, target: Record<string, unknown>, jobId: string) {
  const from = source.signatureInputs as Record<string, Input> | undefined;
  if (!from?.[jobId]) return;
  const { [jobId]: moved, ...remaining } = from;
  target.signatureInputs = { ...(target.signatureInputs as Record<string, Input>), [jobId]: moved };
  source.signatureInputs = remaining;
}

// Bind choices to source stop identities, never to optimizer order or customer notes.
export function signatureInputs(jobs: Job[], byJob: Map<string, JobStop[]>) {
  const inputs: Record<string, Input> = {};
  for (const job of jobs) {
    const policy = job.signaturePolicy;
    const stops = byJob.get(job.id) ?? [];
    const delivery = stops.find(s => s.stopType === 'DROPOFF' || s.stopType === 'SERVICE');
    const pickup = stops.find(s => s.stopType === 'PICKUP');
    if (!policy || !delivery || delivery.address !== job.deliveryAddress ||
        !samePoint(delivery.location, job.deliveryLocation) ||
        (pickup && !samePoint(pickup.location, job.pickupLocation)) ||
        stops.some(s => s.organizationId !== job.organizationId || s.jobId !== job.id) ||
        stops.length !== (job.pickupAddress ? 2 : 1) ||
        (job.pickupAddress ? pickup?.address !== job.pickupAddress : !!pickup)) continue;
    inputs[job.id] = { id: policy.id, delivery: delivery.id, ...(pickup ? { pickup: pickup.id } : {}) };
  }
  return inputs;
}

/** Null is an unresolved or stale decision, never implicit permission to omit proof. */
export function signatureFlags(job: Job, snapshot: unknown, stops: Stop[]) {
  const policy = job.signaturePolicy;
  const input = (snapshot as Record<string, Input> | null)?.[job.id];
  if (!policy?.id || input?.id !== policy.id || typeof policy.delivery !== 'boolean' ||
      typeof input.delivery !== 'string' || !input.delivery) return null;
  const flags = new Map([[input.delivery, policy.delivery]]);
  if (job.pickupAddress) {
    if (typeof policy.pickup !== 'boolean' || typeof input.pickup !== 'string' ||
        !input.pickup || input.pickup === input.delivery) return null;
    flags.set(input.pickup, policy.pickup);
  } else if (policy.pickup !== undefined || input.pickup !== undefined) return null;
  const actual = stops.filter(s => s.jobId === job.id);
  if (actual.length !== flags.size || new Set(actual.map(s => s.jobStopId)).size !== flags.size ||
      actual.some(s => !flags.has(s.jobStopId))) return null;
  return flags;
}

export function signatureMismatch(job: Job, snapshot: unknown, stops: (Stop & { proofRequired: boolean })[]) {
  // Existing published runs predate the policy. Do not reinterpret their saved stop flags.
  if (job.signaturePolicy == null && snapshot == null) return false;
  const flags = signatureFlags(job, snapshot, stops);
  return !flags || stops.some(s => s.jobId === job.id && flags.get(s.jobStopId) !== s.proofRequired);
}
