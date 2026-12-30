import { expect, test } from '@playwright/test';

const payload = (state = 'summary', reason = 'completed') => ({
  organization: { id: 'public', name: 'Trovan', slug: 'trovan', branding: {} },
  locationSharing: { state, reason },
  routeRun: { id: 'public-route', status: state === 'active' ? 'in_progress' : reason === 'completed' ? 'completed' : 'assigned', completedAt: reason === 'completed' ? new Date().toISOString() : null },
  stops: [],
  // Deliberately present unsafe fields in a summary response to test client defense in depth.
  vehicle: { id: 'public-vehicle', make: 'Test', model: 'Van', licensePlate: 'Assigned vehicle' },
  latestTelemetry: { latitude: 39.75, longitude: -104.99, timestamp: new Date().toISOString() },
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
});

for (const width of [1536, 898, 390]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`status-only tracking ${width} ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ colorScheme });
      await page.addInitScript(mode => localStorage.setItem('trovan.theme.mode', mode), colorScheme);
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/public/tracking/**', route => route.fulfill({ json: payload() }));
      await page.goto('/track/synthetic-lifetime?dataMode=live');
      await expect(page.getByRole('heading', { name: 'Route completed', exact: true })).toBeVisible();
      await expect(page.getByText('This does not confirm an individual delivery.', { exact: false })).toBeVisible();
      await expect(page.getByText(/Delivery completed|Delivery status/i)).toHaveCount(0);
      await expect(page.getByText('Live location is no longer shared.', { exact: false })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Vehicle', exact: true })).toHaveCount(0);
      await expect(page.getByText('39.750', { exact: false })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.locator('.MuiPaper-root').evaluateAll(elements => elements.every(element => {
        const bounds = element.getBoundingClientRect(); return bounds.left >= 0 && bounds.right <= innerWidth;
      }))).toBe(true);
      await page.screenshot({ path: `.tmp/playwright/public-tracking/tracking-summary-${width}-${colorScheme}.png`, fullPage: true });
      expect(errors).toEqual([]);
    });
  }
}

test('HTTP items render as stops only while shared; a missing expiry hides the page', async ({ page }) => {
  await page.clock.install();
  const { stops: _stops, ...active } = payload('active', '');
  const items = [
    { id: 'public-stop-1', stopSequence: 1, status: 'ARRIVED' },
    { id: 'public-stop-2', stopSequence: 2, status: 'DISPATCHED' },
  ];
  let data: Record<string, unknown> = { ...active, items, total: 2 };
  await page.route('**/api/public/tracking/**', route => route.fulfill({ json: { data } }));
  await page.goto('/track/synthetic-lifetime?dataMode=live');
  await expect(page.getByText('2 stops', { exact: true })).toBeVisible();
  await expect(page.getByText('Stop 2', { exact: true })).toBeVisible();
  data = { ...data, locationSharing: { state: 'summary', reason: 'reassigned' } };
  await page.clock.fastForward(15_100);
  await expect(page.getByText(/Last reported route status: in progress/i)).toBeVisible();
  await expect(page.getByText('Stop 2', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/39\.750/)).toHaveCount(0);
  data = { ...active, items, total: 2, expiresAt: undefined };
  await page.clock.fastForward(15_100);
  await expect(page.getByRole('heading', { name: 'Tracking link unavailable' })).toBeVisible();
  await expect(page.getByText(/39\.750/)).toHaveCount(0);
});

test('a canceled route does not imply a canceled delivery', async ({ page }) => {
  const summary = payload('summary', 'cancelled');
  summary.routeRun.status = 'cancelled';
  await page.route('**/api/public/tracking/**', route => route.fulfill({ json: summary }));
  await page.goto('/track/synthetic-lifetime?dataMode=live');
  await expect(page.getByRole('heading', { name: 'Route canceled', exact: true })).toBeVisible();
  await expect(page.getByText(/Delivery canceled|Delivery status|39\.750/i)).toHaveCount(0);
});

test('active location is removed on next lifecycle refresh; errors hide cached location and retry works by keyboard', async ({ page }) => {
  await page.clock.install();
  let state = 'active'; let fail = false;
  await page.route('**/api/public/tracking/**', route => fail
    ? route.fulfill({ status: 503, json: { message: 'Temporarily unavailable' } })
    : route.fulfill({ json: payload(state, state === 'active' ? '' : 'reassigned') }));
  await page.goto('/track/synthetic-lifetime?dataMode=live');
  await expect(page.getByText('39.750', { exact: false })).toBeVisible();
  state = 'summary'; await page.clock.fastForward(15_100);
  await expect(page.getByRole('heading', { name: 'Location sharing ended', exact: true })).toBeVisible();
  await expect(page.getByText(/Last reported route status: assigned/i)).toBeVisible();
  await expect(page.getByText('assigned', { exact: true })).toHaveCount(0);
  await expect(page.getByText('39.750', { exact: false })).toHaveCount(0);
  fail = true; await page.clock.fastForward(15_100);
  await expect(page.getByRole('heading', { name: 'Tracking link unavailable' })).toBeVisible();
  await expect(page.getByText('39.750', { exact: false })).toHaveCount(0);
  await page.screenshot({ path: '.tmp/playwright/public-tracking/tracking-error.png', fullPage: true });
  fail = false; await page.getByRole('button', { name: 'Try again' }).focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Location sharing ended', exact: true })).toBeVisible();
});

test('an open page removes its summary when the link expires', async ({ page }) => {
  await page.clock.install();
  await page.route('**/api/public/tracking/**', route => route.fulfill({ json: { ...payload(), expiresAt: new Date(Date.now() + 5000).toISOString() } }));
  await page.goto('/track/synthetic-lifetime?dataMode=live');
  await expect(page.getByRole('heading', { name: 'Route completed', exact: true })).toBeVisible();
  await page.clock.fastForward(6000);
  await expect(page.getByRole('heading', { name: 'Tracking link unavailable' })).toBeVisible();
});

test('an unresponsive refresh cannot leave old coordinates on screen indefinitely', async ({ page }) => {
  await page.clock.install(); let requests = 0;
  await page.route('**/api/public/tracking/**', async route => {
    requests++;
    if (requests === 1) await route.fulfill({ json: payload('active', '') });
    // Subsequent request deliberately remains unanswered until page teardown.
  });
  await page.goto('/track/synthetic-lifetime?dataMode=live');
  await expect(page.getByText('39.750', { exact: false })).toBeVisible();
  await page.clock.fastForward(21_000);
  await expect(page.getByText('39.750', { exact: false })).toHaveCount(0);
});
test('a public link never consumes fleet map tiles, even while a location is shared', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', r => {
    const host = new URL(r.url()).hostname;
    if (/(^|\.)(arcgis\.com|arcgisonline\.com|cartocdn\.com)$/.test(host)) requests.push(host);
  });
  await page.route('**/api/public/tracking/**', route => route.fulfill({ json: payload('active', '') }));
  await page.goto('/track/synthetic-lifetime?dataMode=live');
  await expect(page.getByText('39.750', {exact:false})).toBeVisible();
  await expect(page.locator('.leaflet-container, .maplibregl-map')).toHaveCount(0);
  expect(requests).toEqual([]);
});
