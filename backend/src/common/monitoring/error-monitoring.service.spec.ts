import { describe, expect, it, vi } from 'vitest';
import { ErrorMonitoringService, sanitizeErrorText } from './error-monitoring.service';

describe('error monitoring redaction', () => {
  it('redacts contact details and bearer-shaped tokens', () => {
    const sanitized = sanitizeErrorText(
      'customer@example.com 303-555-0100 eyJabcdefghij.abcdefghijk.abcdefghijkl',
    );
    expect(sanitized).not.toContain('customer@example.com');
    expect(sanitized).not.toContain('303-555-0100');
    expect(sanitized).not.toContain('eyJabcdefghij');
  });

  it('redacts a labelled support capability from error text', () => {
    const capability = `_${'a'.repeat(42)}`;
    const sanitized = sanitizeErrorText(
      `Upstream rejected x-trovan-support-capability: ${capability}`,
    );
    expect(sanitized).toContain('x-trovan-support-capability');
    expect(sanitized).not.toContain(capability);
    expect(sanitizeErrorText(`Unhandled value ${capability}`)).not.toContain(capability);
  });

  it('does not expose a partial capability at the diagnostic size limit', () => {
    const capability = 'a'.repeat(43);
    const sanitized = sanitizeErrorText(`${'x'.repeat(7_990)} ${capability}`);
    expect(sanitized).not.toContain(capability.slice(0, 9));
    expect(sanitized.length).toBeLessThanOrEqual(8_000);
  });

  it('does not send a support capability in monitoring context', async () => {
    const capability = 'a'.repeat(43);
    const config = {
      get: vi.fn((name: string, fallback?: string) =>
        name === 'ERROR_MONITORING_WEBHOOK_URL'
          ? 'https://monitoring.example.test/events'
          : fallback),
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 202 }));
    try {
      new ErrorMonitoringService(config as any).capture({
        source: 'backend',
        message: 'Synthetic support error',
        context: {
          headers: { 'x-trovan-support-capability': capability },
          supportCapability: capability,
          requestId: 'req_1',
        },
      });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(JSON.stringify(body)).not.toContain(capability);
      expect(body.context.requestId).toBe('req_1');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('returns the correlation id sent to the external receiver', async () => {
    const config = {
      get: vi.fn((name: string, fallback?: string) => {
        if (name === 'ERROR_MONITORING_WEBHOOK_URL') {
          return 'https://monitoring.example.test/events';
        }
        return fallback;
      }),
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 202 }));
    const service = new ErrorMonitoringService(config as any);
    const eventId = service.capture({
      source: 'backend',
      message: 'Synthetic test',
    });

    expect(eventId).toMatch(/^[0-9a-f-]{36}$/);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.eventId).toBe(eventId);
    fetchMock.mockRestore();
  });
});
