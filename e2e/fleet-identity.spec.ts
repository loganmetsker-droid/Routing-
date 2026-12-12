import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

// Use the authenticated HTTP path, not preview GPS or mutable inventory as truth.
// Routes/stops survive independently of whether a corresponding GPS report exists.
async function openDispatchWithFeed(page: Page, multiple: boolean) {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-gps-test' });
  await page.route(/arcgisonline\.com|arcgis\.com/, route => route.abort());
  const jobs = [
    { id: 'job-north', customerName: 'North test stop', deliveryAddress: 'North stop', deliveryLocation: { lat: 39.748, lng: -104.998 } },
    { id: 'job-south', customerName: 'South test stop', deliveryAddress: 'South stop', deliveryLocation: { lat: 39.728, lng: -104.975 } },
  ];
  const vehicles = [
    { id: 'veh-1', licensePlate: 'DEN-112', make: 'Ford', model: 'Transit', status: 'available' },
    { id: 'veh-2', licensePlate: 'DEN-220', make: 'Chevy', model: 'Express', status: 'available' },
  ].map(v => ({ ...v, currentLocation: { lat: 39.76, lng: -105.03 } }));
  const routes = [
    { id: 'route-alpha-001', vehicleId: 'veh-1', jobIds: ['job-north'], status: 'in_progress',
      polyline: { coordinates: [[-105.0,39.751],[-104.998,39.748]] } },
    { id: 'route-beta-002', vehicleId: multiple ? 'veh-1' : 'veh-2', jobIds: ['job-south'], status: 'planned' },
  ];
  for (const [path, body] of Object.entries({
    '/api/auth/me': { user: { id: 'dispatcher', organizationId: 'test-org', sessionId: 'test-session', role: 'DISPATCHER' } },
    '/api/dispatch/board': { routeRuns: [], routeRunStops: [], exceptions: [] },
    '/api/dispatch/routes': { routes }, '/api/jobs': { jobs }, '/api/drivers': { drivers: [] }, '/api/vehicles': { vehicles },
    '/api/tracking/overview': { vehicles: [
      { vehicleId: 'veh-1', latitude: 39.762, longitude: -105.018, vehicleInfo: { licensePlate: 'DEN-112' },
        ...(multiple ? {} : { timestamp: '2024-01-07T09:12:00Z', accuracyMeters: 14 }) },
    ] },
  })) await page.route('**' + path, route => route.fulfill({ json: body }));
  await page.goto('/dispatch?dataMode=live');
}

test('dispatch outlines actual route geometry and inspects a keyboard-selected truck at street detail', async ({ page }) => {
  await openDispatchWithFeed(page, false);
  const markers = page.locator('.custom-vehicle-marker');
  const target = markers.and(page.locator('[title^="DEN-112"]'));
  await expect(target).toHaveAttribute('title', /Last known position · stale report/);
  await expect(markers.and(page.locator('[title^="DEN-220"]'))).toHaveCount(0);
  await expect(page.locator('.custom-stop-marker').first()).toBeAttached();
  const outline = page.locator('path.fleet-route-outline').first();
  const line = page.locator('path.trovan-route-line').first();
  await expect(outline).toHaveAttribute('stroke', '#ffffff');
  await expect(outline).toHaveAttribute('d', await line.getAttribute('d') || 'missing geometry');
  expect(Number(await outline.getAttribute('stroke-width'))).toBeGreaterThan(Number(await line.getAttribute('stroke-width')));

  const anchor = () => target.evaluate((el: HTMLElement) => {
    const css = getComputedStyle(el);
    return { width: parseFloat(css.width), height: parseFloat(css.height), x: -parseFloat(css.marginLeft), y: -parseFloat(css.marginTop) };
  });
  const before = await anchor();
  expect(before.y).toBe(before.height);
  expect(before.x).toBe(before.width / 2);
  await target.focus();
  await page.keyboard.press('Enter');
  const popup = page.locator('.leaflet-popup-content');
  await expect(popup).toContainText('Reported accuracy: 14 m');
  await expect(popup).toContainText('Last known position');
  await expect(popup.locator('time')).toHaveAttribute('datetime', '2024-01-07T09:12:00Z');
  await popup.getByRole('button', { name: 'Inspect street detail' }).focus();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await anchor()).width).toBeGreaterThan(before.width);
  const after = await anchor();
  expect(after.y).toBe(after.height);
  expect(after.x).toBe(after.width / 2);
  await expect(popup).toContainText('Reported accuracy: 14 m');
});

test('one truck assigned two routes is one reported point, not two live vehicles', async ({ page }) => {
  await openDispatchWithFeed(page, true);
  const truck = page.locator('.custom-vehicle-marker[title^="DEN-112"]');
  await expect(truck).toHaveCount(1);
  await expect(truck).toHaveAttribute('title', /2 route assignments/);
  await truck.focus();
  await page.keyboard.press('Enter');
  const popup = page.locator('.leaflet-popup-content');
  await expect(popup).toContainText('route-alpha-001');
  await expect(popup).toContainText('route-beta-002');
  await expect(popup).toContainText('Report time unavailable');
  await expect(popup).toContainText('GPS accuracy not reported');
});
