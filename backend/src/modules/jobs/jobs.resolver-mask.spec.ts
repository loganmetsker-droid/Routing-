import { describe, expect, it } from 'vitest';
import { JobsResolver } from './jobs.resolver';
import type { Job } from './entities/job.entity';

describe('Job GraphQL field serialization', () => {
  it('applies the same access-code masking to query and mutation Job fields', () => {
    const resolver = new JobsResolver({} as any);
    const job = { routingRequirements: { site: {
      accessCode: 'synthetic-legacy-code', accessCodeEncrypted: { ciphertext: 'synthetic-envelope' },
      accessNotes: 'Use loading dock',
    } } } as unknown as Job;
    expect(resolver.routingRequirements(job)).toEqual({ site: {
      accessNotes: 'Use loading dock', accessCodeConfigured: true,
    } });
    expect(job.routingRequirements?.site?.accessCode).toBe('synthetic-legacy-code');
    expect(resolver.routingRequirements({} as Job)).toBeUndefined();
  });
});
