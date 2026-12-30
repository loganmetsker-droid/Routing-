import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test('changing basemaps while a zoom frame is pending leaves the next map usable', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.route(/https:\/\/[^/]*(?:arcgis\.com|arcgisonline\.com)\//, route => route.abort());
  await page.goto('/fleet-map?dataMode=preview');
  const map = page.locator('.leaflet-container');
  const canvas = map.locator('.leaflet-gl-layer canvas');
  await expect(canvas).toBeVisible();
  const dusk = page.getByRole('button', { name: 'Dusk', exact: true });
  // Dispatch in one turn so React replaces the layer before the next frame.
  await dusk.evaluate(button => {
    const proxy = document.querySelector('.leaflet-proxy');
    if (!proxy) throw new Error('Missing Leaflet zoom proxy');
    const end = 'webkitTransition' in document.documentElement.style ? 'webkitTransitionEnd' : 'transitionend';
    proxy.dispatchEvent(new TransitionEvent(end, { propertyName: 'transform' }));
    button.click();
  });
  await expect(map).toHaveAttribute('data-basemap-appearance', 'streets');
  await expect(canvas).toBeVisible();
  const initialWidth = (await canvas.boundingBox())!.width;
  await page.setViewportSize({ width: 898, height: 850 });
  await expect.poll(async () => (await canvas.boundingBox())!.width).toBeLessThan(initialWidth - 100);
  const marker = map.locator('.custom-vehicle-marker').first();
  const before = (await marker.boundingBox())!.x;
  await map.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => Math.abs((await marker.boundingBox())!.x - before)).toBeGreaterThan(20);
  expect(errors).toEqual([]);
});

test('desk opens two independent authenticated fleet monitors without sharing its opener', async ({ page, context }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.goto('/dispatch?dataMode=preview');
  const opener = page.getByRole('link', { name: 'Open fleet map in a new window' });
  await expect(opener).toHaveAttribute('rel', /noopener/);
  const open = async () => {
    const popup = context.waitForEvent('page');
    await opener.focus();
    await page.keyboard.press('Enter');
    const monitor = await popup;
    await expect(monitor.getByRole('heading', { name: 'Fleet map', exact: true })).toBeVisible();
    return monitor;
  };
  const first = await open();
  const second = await open();
  expect(await first.evaluate(() => window.opener === null)).toBe(true);
  await first.getByLabel('Map scope').selectOption({ index: 1 });
  await expect(second.getByLabel('Map scope')).toHaveValue('');
  await expect(first.getByRole('button', { name: 'Fit selection', exact: true })).toBeVisible();
  const fit = second.getByRole('button', { name: 'Fit whole fleet', exact: true });
  await expect(fit).toBeVisible();
  await second.locator('.leaflet-container').focus();
  const marker = second.locator('.custom-vehicle-marker').first();
  const start = (await marker.boundingBox())!.x;
  await second.keyboard.press('ArrowRight');
  await expect.poll(async () => Math.abs((await marker.boundingBox())!.x - start)).toBeGreaterThan(20);
  await fit.focus();
  await second.keyboard.press('Enter');
  await expect.poll(async () => Math.abs((await marker.boundingBox())!.x - start)).toBeLessThan(3);
  await expect(second.getByRole('checkbox', { name: 'Follow Dispatch selection' })).not.toBeChecked();
  await second.getByRole('button', { name: 'Dusk', exact: true }).click();
  await expect(first.getByRole('button', { name: 'Daylight', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await second.getByRole('checkbox', { name: 'Follow Dispatch selection' }).check();
  const beta = page.getByRole('button', { name: 'Select Route beta-002', exact: true });
  await beta.click();
  await expect(second.getByLabel('Map scope')).toHaveValue('route:route-beta-002');
  const alpha = page.getByRole('button', { name: 'Select Route alpha-001', exact: true });
  await alpha.focus();
  await page.keyboard.press('Enter');
  await expect(second.getByLabel('Map scope')).toHaveValue('route:route-alpha-001');
  await second.getByLabel('Map scope').selectOption('');
  await expect(second.getByRole('checkbox', { name: 'Follow Dispatch selection' })).not.toBeChecked();
  await beta.click();
  await expect(second.getByLabel('Map scope')).toHaveValue('');
  await expect(page.getByTestId('dispatch-board-page')).toBeVisible();
  await page.getByRole('region', { name: 'Exceptions inbox' }).getByRole('button', { name: 'Locate route on map' }).click();
  await expect(page.locator('[data-map-display-mode="selected"]').first()).toBeAttached();
  await page.getByRole('button', { name: 'Show whole fleet' }).click();
  await expect(page.locator('[data-map-display-mode="all"]').first()).toBeAttached();
  await page.goto('/routing?dataMode=preview');
  await expect(page.getByRole('link', { name: 'Open fleet map in a new window' })).toHaveAttribute('href', '/fleet-map?dataMode=preview');
});

test('monitor hides private data on denied recheck and retries without displaying a false empty fleet', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-monitor' });
  const me = { user: { id: 'operator', organizationId: 'test-org', sessionId: 'test-session', role: 'DISPATCHER' } };
  await page.route('**/api/auth/me', route => route.fulfill({ json: me }));
  for (const [path, body] of Object.entries({
    '/api/dispatch/routes': { routes: [] }, '/api/jobs': { jobs: [] },
    '/api/vehicles': { vehicles: [] }, '/api/drivers': { drivers: [] },
  })) await page.route('**' + path, route => route.fulfill({ json: body }));
  let status = 200;
  await page.route('**/api/tracking/overview', route => route.fulfill({ status, json: status === 200
    ? { vehicles: [{ vehicleId: 'standalone', latitude: 39.75, longitude: -104.99, timestamp: new Date().toISOString(), vehicleInfo: { licensePlate: 'MONITOR-TEST' } }] }
    : { message: 'Denied' } }));
  await page.goto('/fleet-map?dataMode=live');
  await expect(page.getByRole('option', { name: 'MONITOR-TEST' })).toHaveCount(1);
  await expect(page.locator('.custom-vehicle-marker')).toHaveCount(1);
  status = 403;
  await page.getByRole('button', { name: 'Refresh fleet map' }).click();
  await expect(page.getByRole('alert')).toContainText('Fleet map access unavailable');
  await expect(page.locator('.leaflet-container')).toHaveCount(0);
  await expect(page.getByText('MONITOR-TEST')).toHaveCount(0);
  status = 200;
  await page.getByRole('button', { name: 'Retry fleet map' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.custom-vehicle-marker')).toHaveCount(1);
  const other = await page.context().newPage();
  await other.goto('/login?dataMode=live');
  await other.evaluate(() => localStorage.removeItem('authToken'));
  await expect(page.locator('.leaflet-container')).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'MONITOR-TEST' })).toHaveCount(0);
});

test('denied desk cannot request route messages or steer a following monitor; keyboard retry restores both', async ({ page, context }) => {
  const routeId = 'route-scope-1';
  const monitor = await context.newPage();
  for (const tab of [page, monitor]) {
    await preparePreviewSession(tab, { role: 'dispatcher', authToken: 'synthetic-fleet-scope' });
    await tab.route(/arcgisonline\.com|arcgis\.com/, route => route.abort());
  }
  let denied = true;
  let onBoard = true;
  const reads: boolean[] = [];
  const feeds = {
    '/api/auth/me': { user: { id: 'desk', organizationId: 'test-org', sessionId: 'test-session', role: 'DISPATCHER' } },
    '/api/dispatch/routes': { routes: [{ id: routeId, status: 'planned', jobIds: [] }] },
    '/api/jobs': { jobs: [] }, '/api/drivers': { drivers: [] }, '/api/vehicles': { vehicles: [] },
    '/api/tracking/overview': { vehicles: [] },
  };
  for (const [path, json] of Object.entries(feeds)) await context.route('**' + path, route => route.fulfill({ json }));
  await page.route('**/api/drivers', route => denied
    ? route.fulfill({ status: 403, json: { message: 'Denied' } })
    : route.fulfill({ json: { drivers: [] } }));
  await page.route('**/api/dispatch/board', route => route.fulfill({ json: {
    routeRuns: onBoard ? [{ id: routeId, status: 'assigned' }] : [], routeRunStops: [], exceptions: [],
  } }));
  await page.route('**/api/route-runs/*/messages', route => {
    reads.push(denied);
    return route.fulfill({ json: { messages: [], unreadCount: 0 } });
  });
  await monitor.goto('/fleet-map?dataMode=live');
  const follow = monitor.getByRole('checkbox', { name: 'Follow Dispatch selection' });
  const scope = monitor.getByLabel('Map scope');
  await expect(scope.locator('option')).toHaveCount(2);
  await follow.check();
  await page.clock.install();
  await page.goto('/dispatch?dataMode=live');
  await expect(page.getByRole('heading', { name: 'Dispatch access unavailable' })).toBeVisible();
  await expect(page.getByTestId('dispatch-board-page')).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Affected sources: Drivers');
  await expect.soft(scope).toHaveValue('');
  expect.soft(reads).toEqual([]);

  denied = false;
  await page.getByRole('button', { name: 'Retry dispatch data' }).press('Enter');
  await expect(page.getByTestId('dispatch-route-card-' + routeId)).toBeVisible();
  await expect(scope).toHaveValue('route:' + routeId);
  await expect.poll(() => reads).toEqual([false]);

  // A route may still exist in the monitor's own snapshot after leaving the desk.
  onBoard = false;
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('dispatch-route-card-' + routeId)).toHaveCount(0);
  await scope.selectOption('');
  await expect(follow).not.toBeChecked();
  await follow.check();
  await expect(follow).toBeChecked();
  await expect(scope).toHaveValue('');
});

test('a driver-only session never loads the fleet monitor', async ({ page }) => {
  await preparePreviewSession(page, { role: 'driver' });
  let trackingReads = 0;
  page.on('request', req => { if (req.url().includes('/api/tracking/overview')) trackingReads++; });
  await page.goto('/fleet-map?dataMode=preview');
  await expect(page).toHaveURL(/\/driver(?:\?|$)/);
  await expect(page.getByRole('heading', { name: 'Fleet map', exact: true })).toHaveCount(0);
  expect(trackingReads).toBe(0);
});

test('unverified and signed-out sessions cannot request fleet data', async ({ page }) => {
  let reads = 0;
  page.on('request', req => { if (req.url().includes('/api/tracking/overview')) reads++; });
  await page.goto('/fleet-map?dataMode=live');
  await expect(page).toHaveURL(/\/login/);
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-unverified-identity' });
  await page.route('**/api/auth/me', route => route.fulfill({ status: 503, json: { message: 'Unavailable' } }));
  await page.goto('/fleet-map?dataMode=live');
  await expect(page.getByRole('alert')).toContainText('could not verify your session');
  await expect(page.locator('.leaflet-container')).toHaveCount(0);
  expect(reads).toBe(0);
});

for (const width of [1440, 898, 390]) for (const theme of ['light', 'dark']) {
  test(`monitor has readable controls and a usable map at ${width} in ${theme}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), theme);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/fleet-map?dataMode=preview');
    await expect(page.getByRole('heading', { name: 'Fleet map', exact: true })).toBeVisible();
    const map = page.locator('.leaflet-container');
    const mark = page.getByRole('img', { name: 'Trovan', exact: true });
    await expect(mark).toBeVisible();
    await expect.poll(() => mark.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(778);
    await expect(mark).toHaveCSS('filter', theme === 'light' ? 'brightness(0.18)' : 'none');
    expect((await map.boundingBox())?.height).toBeGreaterThan(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(page.getByRole('button', { name: 'Daylight', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Dusk', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Dusk', exact: true })).toHaveAttribute('aria-pressed', 'true');
    if (theme === 'light') await page.getByRole('button', { name: 'Daylight', exact: true }).click();
    if (process.env.TROVAN_CAPTURE_FLEET_MAPS === '1') {
      // Capture only loaded geographic imagery. Offline UI checks do not prove tile access.
      await expect(map).toHaveAttribute('data-basemap-state', 'ready', { timeout: 30_000 });
      await page.screenshot({ path: `.tmp/playwright/fleet-monitor-${width}-${theme}.png` });
    }
  });
}
