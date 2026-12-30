import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const feeds = {
  'Dispatch board': { path: '/api/dispatch/board', body: { routeRuns: [], routeRunStops: [], exceptions: [{ id: 'known-exception', code: 'DELAY', message: 'Existing dispatch exception', status: 'OPEN', createdAt: '2026-09-15T15:00:00Z' }], dispatchReadiness: {} } },
  Routes: { path: '/api/dispatch/routes', body: { routes: [] } },
  Jobs: { path: '/api/jobs', body: { jobs: [] } },
  Drivers: { path: '/api/drivers', body: { drivers: [] } },
  Vehicles: { path: '/api/vehicles', body: { vehicles: [] } },
};
type Feed = keyof typeof feeds;
async function setup(page: Page) {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-dispatch-data-test' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
  const statuses: Record<Feed, number> = { 'Dispatch board': 200, Routes: 200, Jobs: 200, Drivers: 200, Vehicles: 200 };
  for (const name of Object.keys(feeds) as Feed[]) {
    const feed = feeds[name];
    await page.route(`**${feed.path}`, route => route.fulfill({ status: statuses[name], json: statuses[name] === 200 ? feed.body : { message: 'Synthetic unavailable source' } }));
  }
  return statuses;
}

test('session recheck hides cached dispatch on outage and clears it on suspension', async ({ page, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Synthetic session on loopback only');
  await setup(page);
  let status = 503;
  await page.route('**/api/auth/session-status', route => route.fulfill({ status }));
  await page.goto('/dispatch?dataMode=live');
  const board = page.getByTestId('dispatch-board-page');
  await expect(board).toBeVisible();
  const resume = () => page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    window.dispatchEvent(new PageTransitionEvent('pageshow'));
  });
  const unavailable = page.waitForResponse(r => r.url().endsWith('/api/auth/session-status') && r.status() === 503);
  await resume();
  await unavailable;
  const cover = page.getByRole('dialog', { name: 'Workspace hidden' });
  await expect(cover).toBeVisible();
  await expect(board).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(cover).toBeVisible();
  status = 204;
  await cover.getByRole('button', { name: 'Check access' }).press('Enter');
  await expect(board).toBeVisible();
  status = 401;
  await resume();
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
  await expect(board).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('authToken'))).toBeNull();
});

for (const name of Object.keys(feeds) as Feed[]) {
  test(`Dispatch does not treat failed ${name} as an empty operation`, async ({ page }) => {
    const statuses = await setup(page);
    statuses[name] = 503;
    await page.goto('/dispatch?dataMode=live', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Dispatch data unavailable', exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText(`Affected sources: ${name}`);
    await expect(page.getByTestId('dispatch-board-page')).toHaveCount(0);
    statuses[name] = 200;
    await page.getByRole('button', { name: 'Retry dispatch data', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('dispatch-board-page')).toBeVisible();
    await page.getByRole('button', { name: 'Dispatch All (0)', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('No routes currently pass dispatch readiness checks.');
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Dispatch ready routes', exact: true })).toBeDisabled();
  });
}

for (const mode of ['light', 'dark']) {
  for (const width of [1536, 898, 390]) {
    test(`Dispatch distinguishes stale and denied cached data at ${width}px ${mode}`, async ({ page }) => {
      const statuses = await setup(page);
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.setViewportSize({ width, height: 900 });
      await page.clock.install();
      await page.goto('/dispatch?dataMode=live', { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('dispatch-board-page')).toBeVisible();
      statuses['Dispatch board'] = 503;
      await page.clock.fastForward(31_000);
      await expect(page.getByRole('alert').filter({ hasText: 'Dispatch refresh incomplete' })).toBeVisible();
      await expect(page.getByRole('alert').filter({ hasText: 'Dispatch refresh incomplete' })).toContainText('Dispatch board: last loaded');
      await expect(page.getByTestId('dispatch-board-page')).toBeVisible();
      await page.screenshot({ path: `.tmp/playwright/u8-dispatch-stale-${width}-${mode}.png`, timeout: 10000 });
      await expect(page.getByText('Existing dispatch exception', { exact: true })).toBeVisible();
      statuses['Dispatch board'] = 403;
      await page.getByRole('button', { name: 'Retry dispatch data', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Dispatch access unavailable', exact: true })).toBeVisible();
      await expect(page.getByTestId('dispatch-board-page')).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u8-dispatch-denied-${width}-${mode}.png`, timeout: 10000 });
      statuses['Dispatch board'] = 200;
      await page.getByRole('button', { name: 'Retry dispatch data', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('dispatch-board-page')).toBeVisible();
      await expect(page.getByRole('alert').filter({ hasText: 'Dispatch refresh incomplete' })).toHaveCount(0);
    });
  }
}
