import type { Job } from './entities/job.entity';

type Visit = { jobId: string; jobStopId: string; stopSequence: number };

// A job-level manifest cannot prove a pickup leg. Bind the complete lane to
// the actual source IDs returned in solver order, not to user-editable ranks.
export function coversPickups(jobs: Job[], visits: Visit[], solvedIds: unknown, signatureInputs: unknown) {
  const paired = jobs.filter(job => job.pickupAddress);
  if (!paired.length) return true;
  const ordered = [...visits].sort((a, b) => a.stopSequence - b.stopSequence);
  if (!Array.isArray(solvedIds) || solvedIds.length !== ordered.length ||
      new Set(solvedIds).size !== ordered.length ||
      ordered.some((stop, i) => stop.stopSequence !== i + 1 || solvedIds[i] !== stop.jobStopId)) return false;
  return paired.every(job => {
    const input = (signatureInputs as Record<string, { pickup?: string; delivery?: string }>)?.[job.id];
    const pair = ordered.filter(stop => stop.jobId === job.id);
    return pair.length === 2 && pair[0].jobStopId === input?.pickup && pair[1].jobStopId === input?.delivery;
  });
}
