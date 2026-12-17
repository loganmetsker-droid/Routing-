import { makeCargoConfirmation } from '../../src/modules/jobs/cargo-confirmation';
import type { Job } from '../../src/modules/jobs/entities/job.entity';
import { solvedCargoInputs } from '../../src/modules/dispatch/operational-cargo';

export function confirmedTestJob(id: string, organizationId: string, overrides: Partial<Job> = {}): Job {
  const job = { id, organizationId, routingRequirements: { load: { palletCount: 1,
    palletLengthIn: 48, palletWidthIn: 40, palletHeightIn: 45, palletWeightLb: 420, stackable: false } },
    ...overrides } as Job;
  job.cargoConfirmation = makeCargoConfirmation(job, 'synthetic-fleet-operator', 'measured');
  return job;
}

export function testCargoInputs(ids: string[], organizationId: string) {
  return solvedCargoInputs(ids.map((id) => confirmedTestJob(id, organizationId)));
}
