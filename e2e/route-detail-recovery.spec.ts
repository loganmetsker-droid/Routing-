import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) {
  for (const mode of ['light', 'dark']) {
    test(`route detail outage and message recovery ${width} ${mode}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-route-test' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
        id: 'test-dispatcher', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org',
      } } }));
      let routeStatus = 503;
      let messagesFailed = true;
      await page.route('**/api/route-runs/test-run', route => route.fulfill({
        status: routeStatus,
        json: routeStatus === 200 ? { data: { routeRun: { id: 'test-run', status: 'planned' }, stops: [] } } : { message: 'Test outage' },
      }));
      await page.route('**/api/route-runs/test-run/messages', route => route.fulfill({
        status: messagesFailed ? 503 : 200,
        json: messagesFailed ? { message: 'Messages unavailable' } : { messages: [{
          id: 'message-1', routeId: 'test-run', senderRole: 'DISPATCH', body: 'Recovery verified', createdAt: new Date().toISOString(),
        }] },
      }));
      await page.goto('/route-runs/test-run?dataMode=live');
      await expect(page.getByRole('heading', { name: 'Route details unavailable', exact: true })).toBeVisible();
      await expect(page.getByTestId('route-run-start-button')).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/route-detail-error-${width}-${mode}.png`, fullPage: true });
      routeStatus = 200;
      await page.getByRole('button', { name: 'Retry route details' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { name: 'Route test-run', exact: true })).toBeFocused();
      await expect(page.locator('header').getByText('Dispatch', { exact: true })).toBeVisible();
      await expect(page.getByTestId('route-run-start-button')).toHaveCount(0);
      await expect(page.getByTestId('route-run-complete-button')).toHaveCount(0);
      await expect(page.getByText('Assign a driver before dispatch.')).toBeVisible();
      const bounds = await page.getByTestId('route-run-detail-page').boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      await expect(page.getByText('Messages could not be refreshed.', { exact: false })).toBeVisible();
      await expect(page.getByText('No driver-dispatch messages have been sent for this route yet.')).toHaveCount(0);
      messagesFailed = false;
      await page.getByRole('button', { name: 'Retry messages' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByText('Recovery verified', { exact: false })).toBeVisible();
      await expect(page.getByText('Messages could not be refreshed.', { exact: false })).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/route-detail-recovered-${width}-${mode}.png`, fullPage: true });
    });
  }
}

test('missing preview route never falls back to another route', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.goto('/route-runs/does-not-exist');
  await expect(page.getByRole('heading', { name: 'Route run not found', exact: true })).toBeVisible();
  await expect(page.getByTestId('route-run-detail-page')).toHaveCount(0);
});

for (const [status, title] of [[403, 'Route access denied'], [404, 'Route run not found']] as const) {
  test(`route ${status} has a distinct recovery state`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-route-test' });
    await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
      id: 'test-dispatcher', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org',
    } } }));
    await page.route('**/api/route-runs/denied-run', route => route.fulfill({ status, json: { message: 'Unavailable' } }));
    await page.route('**/api/route-runs/denied-run/messages', route => route.fulfill({ status, json: { message: 'Unavailable' } }));
    await page.goto('/route-runs/denied-run?dataMode=live');
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(page.getByTestId('route-run-detail-page')).toHaveCount(0);
    await page.getByRole('link', { name: 'Back to board' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/dispatch/);
  });
}
