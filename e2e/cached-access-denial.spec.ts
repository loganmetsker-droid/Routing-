import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const cases = [
  { page: 'drivers', endpoint: '/api/drivers', identity: 'Restricted Driver', body: { drivers: [{ id: 'restricted-driver', firstName: 'Restricted', lastName: 'Driver', status: 'ACTIVE' }] }, error: 'Unable to load the driver roster' },
  { page: 'vehicles', endpoint: '/api/vehicles', identity: 'RESTRICTED-PLATE', body: { vehicles: [{ id: 'restricted-vehicle', make: 'Restricted', model: 'Van', licensePlate: 'RESTRICTED-PLATE', status: 'AVAILABLE' }] }, error: 'The fleet could not be loaded' },
  { page: 'jobs', endpoint: '/api/jobs', identity: 'Restricted customer', body: { jobs: [{ id: 'restricted-job', customerName: 'Restricted customer', deliveryAddress: '123 Test Street', status: 'pending', priority: 'normal' }] }, error: 'We could not load your jobs' },
];

for (const item of cases) {
  for (const mode of ['light', 'dark']) {
    for (const width of [1536, 898, 390]) {
      test(`${item.page} hides cached data on denial ${width}px ${mode}`, async ({ page, context }) => {
        await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-cache-denial-test' });
        await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
        await page.setViewportSize({ width, height: 900 });
        await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
        for (const resource of ['drivers', 'vehicles', 'jobs', 'customers']) {
          await page.route(`**/api/${resource}`, route => route.fulfill({ json: { [resource]: [] } }));
        }
        let denied = false;
        let deniedResponses = 0;
        page.on('response', response => {
          if (response.url().includes(item.endpoint) && response.status() === 403) deniedResponses++;
        });
        let holdAllowedRead = false;
        let releaseRead: (() => void) | undefined;
        await page.route(`**${item.endpoint}`, async route => {
          if (!denied && holdAllowedRead) await new Promise<void>(resolve => { releaseRead = resolve; });
          return route.fulfill({ status: denied ? 403 : 200, json: denied ? { message: 'Forbidden' } : item.body });
        });
        await page.goto(`/${item.page}?dataMode=live`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('main')).toContainText(item.identity);
        denied = true;
        await context.setOffline(true);
        await context.setOffline(false);
        await expect.poll(() => deniedResponses, { timeout: 15_000 }).toBeGreaterThan(0);
        await expect(page.getByRole('alert').filter({ hasText: item.error })).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('main')).not.toContainText(item.identity);
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await page.screenshot({ path: `.tmp/playwright/u10-denied-${item.page}-${width}-${mode}.png`, timeout: 10000 });
        denied = false;
        await page.getByRole('button', { name: /^Retry/ }).focus();
        holdAllowedRead = true;
        await page.keyboard.press('Enter');
        await expect.poll(() => Boolean(releaseRead)).toBe(true);
        await expect(page.locator('main')).not.toContainText(item.identity);
        releaseRead!();
        await expect(page.locator('main')).toContainText(item.identity);
      });
    }
  }
}
