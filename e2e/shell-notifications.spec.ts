import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

type OverviewMode = 'loading' | 'error' | 'empty';

async function openLiveShell(page: Page, mode: OverviewMode) {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'notification-shell-test' });
  await page.route('**/api/auth/me', (route) => route.fulfill({
    json: { user: { id: 'test-user', email: 'test@trovan.local', role: 'dispatcher', roles: ['DISPATCHER'] } },
  }));

  const deferred: { release?: () => void } = {};
  await page.route('**/api/notifications/overview', async (route) => {
    if (mode === 'loading') {
      await new Promise<void>((resolve) => { deferred.release = resolve; });
    }
    if (mode === 'error') {
      await route.fulfill({ status: 503, json: { message: 'notification overview unavailable' } });
      return;
    }
    await route.fulfill({
      json: {
        overview: {
          generatedAt: '2026-09-21T12:00:00.000Z',
          emailProvider: 'postmark',
          smsProvider: 'disabled',
          sentLast24Hours: 0,
          failedLast24Hours: 0,
          controls: { emailReady: true, smsReady: false },
        },
      },
    });
  });

  await page.goto('/dashboard?dataMode=live', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Notifications' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Notifications' }).click();
  return deferred;
}

test('notifications disclose a real loading state and then an empty delivery state', async ({ page }) => {
  const deferred = await openLiveShell(page, 'loading');
  await expect(page.getByRole('status')).toContainText('Checking notification delivery status');
  expect(deferred.release).toBeDefined();
  deferred.release?.();
  await expect(page.getByText('No notification delivery activity was reported in the last 24 hours.')).toBeVisible();
  await expect(page.getByText('Email ready · SMS disabled')).toBeVisible();
});

test('notifications disclose an unavailable query rather than an empty state', async ({ page }) => {
  await openLiveShell(page, 'error');
  await expect(page.getByRole('alert')).toContainText('Notification status could not be loaded');
  await expect(page.getByText('No notification delivery activity was reported in the last 24 hours.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry notification status' })).toBeVisible();
});
