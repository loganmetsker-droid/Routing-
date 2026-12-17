import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

async function setup(page: Page) {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-tracking-test' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
  const state = { routes: 200, drivers: 200, overview: 200, health: 200 };
  for (const [key, path, body] of [
    ['routes', '/api/dispatch/routes', { routes: [] }],
    ['drivers', '/api/drivers', { drivers: [] }],
    ['overview', '/api/tracking/overview', { vehicles: [], count: 0, timestamp: '' }],
  ] as const) {
    await page.route(`**${path}`, route => route.fulfill({ status: state[key], json: state[key] === 200 ? body : { message: 'Synthetic unavailable source' } }));
  }
  await page.route('**/api/dispatch/optimizer/health', route => route.fulfill({ status: state.health, json: { status: 'healthy' } }));
  return state;
}

test('Tracking history failure is not an empty trace and denial hides the map', async ({ page }) => {
  await setup(page);
  const location = { vehicleId: 'tracked-vehicle', latitude: 39.74, longitude: -104.99, timestamp: new Date().toISOString(), vehicleInfo: { licensePlate: 'TRACKED-TEST' } };
  await page.route('**/api/tracking/overview', route => route.fulfill({ json: { vehicles: [location], count: 1, timestamp: location.timestamp } }));
  let historyStatus = 503;
  await page.route('**/api/tracking/history/tracked-vehicle?*', route => route.fulfill({ status: historyStatus, json: historyStatus === 200 ? { vehicleId: location.vehicleId, history: [location] } : { message: 'Synthetic history failure' } }));
  await page.goto('/tracking?dataMode=live', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('alert').filter({ hasText: 'could not load' })).toBeVisible();
  await expect(page.getByText(/No recorded telemetry for this vehicle/)).toHaveCount(0);
  await expect(page.locator('.leaflet-container')).toBeVisible();
  historyStatus = 403;
  await page.getByRole('button', { name: 'Refresh signals' }).click();
  await expect(page.getByRole('alert')).toContainText('Tracking access unavailable');
  await expect(page.locator('.leaflet-container')).toHaveCount(0);
  await expect(page.getByText('TRACKED-TEST', { exact: true })).toHaveCount(0);
  historyStatus = 200;
  await page.getByRole('button', { name: 'Retry tracking data' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.leaflet-container')).toBeVisible();
  await expect(page.getByText('1 pings', { exact: true })).toBeVisible();
});

for (const source of ['routes', 'drivers', 'overview', 'health'] as const) {
  test(`Tracking failed ${source} is not empty telemetry`, async ({ page }) => {
    const state = await setup(page);
    state[source] = 503;
    await page.goto('/tracking?dataMode=live', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('alert')).toContainText('Tracking data unavailable');
    await expect(page.getByText('No live telemetry connected', { exact: true })).toHaveCount(0);
    state[source] = 200;
    await page.getByRole('button', { name: 'Retry tracking data' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('No live telemetry connected', { exact: true })).toBeVisible();
  });
}

for (const mode of ['light', 'dark']) for (const width of [1536, 898, 390]) {
  test(`Tracking does not present cached optimizer health as current ${width} ${mode}`, async ({ page, context }) => {
    const state = await setup(page);
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/tracking?dataMode=live', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Optimizer healthy', { exact: true })).toBeVisible();
    state.health = 503;
    await context.setOffline(true);
    await context.setOffline(false);
    await expect(page.getByRole('alert')).toContainText('Optimizer health: last loaded');
    await expect(page.getByText('Optimizer health unavailable', { exact: true })).toBeVisible();
    await expect(page.getByText('Optimizer healthy', { exact: true })).toHaveCount(0);
    await page.screenshot({ path: `.tmp/playwright/u8-optimizer-health-stale-${width}-${mode}.png` });
    state.health = 403;
    await page.getByRole('button', { name: 'Retry tracking data' }).click();
    await expect(page.getByRole('alert')).toContainText('Tracking access unavailable');
    state.health = 200;
    await page.getByRole('button', { name: 'Retry tracking data' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Optimizer healthy', { exact: true })).toBeVisible();
  });
  test(`Tracking refresh outcome ${width} ${mode}`, async ({ page }) => {
    const state = await setup(page);
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/tracking?dataMode=live', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Refresh signals' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Signals checked at' })).toBeVisible();
    state.overview = 503;
    await page.getByRole('button', { name: 'Refresh signals' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Tracking refresh incomplete' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Signals checked at' })).toHaveCount(0);
    await expect(page.getByRole('alert')).toContainText('Vehicle locations: last loaded');
    await page.screenshot({ path: `.tmp/playwright/u8-tracking-stale-${width}-${mode}.png` });
    state.overview = 403;
    await page.getByRole('button', { name: 'Retry tracking data' }).click();
    await expect(page.getByRole('alert')).toContainText('Tracking access unavailable');
    await expect(page.getByRole('button', { name: 'Refresh signals' })).toHaveCount(0);
    await page.screenshot({ path: `.tmp/playwright/u8-tracking-denied-${width}-${mode}.png` });
    state.overview = 200;
    await page.getByRole('button', { name: 'Retry tracking data' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('No live telemetry connected', { exact: true })).toBeVisible();
  });
}
