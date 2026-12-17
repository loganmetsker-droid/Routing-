import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { TelemetryAdmissionService, TelemetryRateLimitError } from './telemetry-admission.service';

describe('TelemetryAdmissionService local development boundary', () => {
  it('allows a short burst but bounds one actor across arbitrary vehicle requests', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-12T12:00:00.000Z'));
    const admission = new TelemetryAdmissionService({ production: false });
    try {
      for (let index = 0; index < 4; index += 1) {
        await expect(admission.admit('org-1', 'driver-1')).resolves.toBeUndefined();
      }
      await expect(admission.admit('org-1', 'driver-1'))
        .rejects.toBeInstanceOf(TelemetryRateLimitError);
      await expect(admission.admit('org-1', 'driver-2')).resolves.toBeUndefined();
      vi.advanceTimersByTime(5000);
      await expect(admission.admit('org-1', 'driver-1')).resolves.toBeUndefined();
    } finally {
      admission.onModuleDestroy();
      vi.useRealTimers();
    }
  });

  it('fails closed in production if no shared Redis admission store is configured', async () => {
    const admission = new TelemetryAdmissionService({ production: true });
    await expect(admission.admit('org-1', 'driver-1'))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    admission.onModuleDestroy();
  });

  it('fails closed quickly when the configured Redis store is unavailable', async () => {
    const admission = new TelemetryAdmissionService({
      redisUrl: 'redis://127.0.0.1:1', production: true,
    });
    try {
      await expect(admission.admit('org-1', 'driver-1'))
        .rejects.toBeInstanceOf(ServiceUnavailableException);
    } finally {
      admission.onModuleDestroy();
    }
  });
});
