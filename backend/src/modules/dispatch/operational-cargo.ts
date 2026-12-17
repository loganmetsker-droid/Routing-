import { BadRequestException } from '@nestjs/common';
import { cargoFingerprint, hasConfirmedCargo } from '../jobs/cargo-confirmation';
import type { Job } from '../jobs/entities/job.entity';

/** Server snapshot of the cargo used to calculate a plan; never supplied by the caller. */
export function solvedCargoInputs(jobs: Job[]): Record<string, string | null> {
  return Object.fromEntries(jobs.map((job) => [job.id, cargoFingerprint(job)]));
}

export function cargoBlocker(job: Job | undefined, solvedInputs: unknown) {
  if (!job || !hasConfirmedCargo(job)) {
    return { code: 'CARGO_CONFIRMATION_REQUIRED' as const,
      message: 'Confirm the cargo measurements before publishing or dispatching.' };
  }
  const fingerprint = cargoFingerprint(job);
  if (!fingerprint || !solvedInputs || typeof solvedInputs !== 'object' ||
      !Object.prototype.hasOwnProperty.call(solvedInputs, job.id) ||
      (solvedInputs as Record<string, unknown>)[job.id] !== fingerprint) {
    return { code: 'CARGO_REOPTIMIZATION_REQUIRED' as const,
      message: 'Reoptimize this route with the current cargo measurements.' };
  }
  return null;
}

export function requireSolvedCargo(jobs: Job[], solvedInputs: unknown) {
  for (const job of jobs) {
    const blocker = cargoBlocker(job, solvedInputs);
    if (blocker) throw new BadRequestException({ ...blocker, jobId: job.id });
  }
}
