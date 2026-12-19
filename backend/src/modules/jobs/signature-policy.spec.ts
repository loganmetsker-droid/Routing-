import type { Job } from './entities/job.entity';
import type { JobStop } from './entities/job-stop.entity';
import { signatureFlags, signatureInputs, signatureMismatch, transferSignatureInput } from './signature-policy';

describe('signature requirements follow the original stop', () => {
  const job = { id: 'j', organizationId: 'org', pickupAddress: 'A', deliveryAddress: 'B',
    signaturePolicy: { id: 'decision', pickup: true, delivery: false } } as Job;
  const sources = [
    { id: 'delivery', jobId: 'j', organizationId: 'org', stopType: 'DROPOFF', address: 'B' },
    { id: 'pickup', jobId: 'j', organizationId: 'org', stopType: 'PICKUP', address: 'A' },
  ] as JobStop[];
  const inputs = signatureInputs([job], new Map([['j', sources]]));
  const stops = sources.map(s => ({ jobId: 'j', jobStopId: s.id, proofRequired: s.id === 'pickup' }));

  it('does not swap the required pickup and optional delivery after reordering', () => {
    expect(signatureMismatch(job, inputs, [...stops].reverse())).toBe(false);
    expect(signatureMismatch(job, inputs, stops.map(s => ({ ...s, proofRequired: !s.proofRequired })))).toBe(true);
  });

  it('blocks incomplete, duplicate, foreign and stale inputs', () => {
    for (const actual of [[], [stops[0]], [stops[0], stops[0]], [...stops, stops[0]]]) {
      expect(signatureFlags(job, inputs, actual)).toBeNull();
    }
    for (const change of [{ organizationId: 'other' }, { address: 'old' }, { jobId: 'other' }]) {
      expect(signatureInputs([job], new Map([['j', [{ ...sources[0], ...change }, sources[1]]]]))).toEqual({});
    }
    expect(signatureMismatch(job, { j: { ...inputs.j, id: 'older' } }, stops)).toBe(true);
    expect(signatureMismatch(job, undefined, stops)).toBe(true);
  });

  it('transfers only the moved job, retaining the identity and the other decisions', () => {
    const from = { signatureInputs: { ...inputs, other: { id: 'other' } } };
    const to = { signatureInputs: { existing: { id: 'existing' } } };
    transferSignatureInput(from, to, job.id);
    expect(from.signatureInputs).toEqual({ other: { id: 'other' } });
    expect(to.signatureInputs).toEqual({ ...inputs, existing: { id: 'existing' } });
    expect(signatureMismatch(job, to.signatureInputs, stops)).toBe(false);
  });

  it('never resolves unknown intent for a new plan or changes a historical published flag', () => {
    const old = { ...job, signaturePolicy: null } as Job;
    expect(signatureFlags(old, undefined, stops)).toBeNull();
    expect(signatureMismatch(old, undefined, stops)).toBe(false);
    expect(signatureMismatch(old, inputs, stops)).toBe(true);
  });
});
