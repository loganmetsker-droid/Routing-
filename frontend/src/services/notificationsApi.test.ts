import { afterEach, describe, expect, it, vi } from 'vitest';
import { getNotificationsOverview } from './notificationsApi';
import { apiFetch } from './api.session';

vi.mock('./api.session', () => ({ apiFetch: vi.fn() }));

describe('notificationsApi pilot defaults', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps SMS visibly disabled in preview while email remains ready', async () => {
    vi.stubGlobal('window', {
      location: { hostname: '127.0.0.1', search: '' },
      __TROVAN_LOCAL_DEMO_PREVIEW__: true,
    } as unknown as Window & typeof globalThis);

    await expect(getNotificationsOverview()).resolves.toMatchObject({
      emailProvider: 'postmark-preview',
      smsProvider: 'disabled',
      controls: {
        emailReady: true,
        smsReady: false,
      },
    });
  });

  it('keeps unconfirmed sends separate from failed and sent deliveries', async () => {
    vi.stubGlobal('window', {
      location: new URL('https://trytrovan.com/settings'),
    } as unknown as Window & typeof globalThis);
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ data: { overview: {
      generatedAt: '2026-10-28T00:00:00.000Z', emailProvider: 'postmark', smsProvider: 'disabled',
      sentLast24Hours: 2, failedLast24Hours: 1, unconfirmedLast24Hours: 3,
      controls: { emailReady: true, smsReady: false },
    } } })));
    await expect(getNotificationsOverview()).resolves.toMatchObject({
      sentLast24Hours: 2, failedLast24Hours: 1, unconfirmedLast24Hours: 3,
    });
  });
});
