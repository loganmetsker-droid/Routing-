import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TelemetryAdmissionService, TelemetryRateLimitError } from './telemetry-admission.service';

const url = process.env.TROVAN6_TEST_REDIS_URL;

describe.skipIf(!url)('Telemetry admission across Redis-backed replicas', () => {
  it('allows no more than four simultaneous fixes for one driver across two processes', async () => {
    const target = new URL(url!);
    if (!['127.0.0.1', 'localhost'].includes(target.hostname) ||
      !['redis:', 'rediss:'].includes(target.protocol)) {
      throw new Error('Use a disposable loopback Redis only');
    }
    const organizationId = randomUUID();
    const actorId = randomUUID();
    const first = new TelemetryAdmissionService({ redisUrl: url, production: true });
    const second = new TelemetryAdmissionService({ redisUrl: url, production: true });
    try {
      const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? first : second).admit(organizationId, actorId)));
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(16);
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(TelemetryRateLimitError);
      }
      await expect(second.admit(organizationId, randomUUID())).resolves.toBeUndefined();
      await expect(first.admit(randomUUID(), actorId)).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 5200));
      await expect(second.admit(organizationId, actorId)).resolves.toBeUndefined();
      await expect(first.admit(organizationId, actorId)).rejects.toBeInstanceOf(TelemetryRateLimitError);
    } finally {
      first.onModuleDestroy();
      second.onModuleDestroy();
    }
  }, 10_000);
});
