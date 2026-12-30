import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const board = {
  routeRuns: [{ id: 'proof-run', status: 'completed', driverId: 'proof-driver', vehicleId: 'proof-vehicle' }],
  routeRunStops: [{ id: 'proof-stop', routeId: 'proof-run', jobId: 'proof-job', stopSequence: 1, status: 'completed', presentation: { customerName: 'Proof test customer', address: '123 Test Street' } }],
  exceptions: [], dispatchReadiness: {},
};
const feeds = {
  'Proof queue': { path: '/api/dispatch/board?proofStatus=true', body: board },
  Drivers: { path: '/api/drivers', body: { drivers: [{ id: 'proof-driver', firstName: 'Proof', lastName: 'Driver', status: 'ACTIVE' }] } },
  Vehicles: { path: '/api/vehicles', body: { vehicles: [{ id: 'proof-vehicle', make: 'Proof', model: 'Van', status: 'AVAILABLE' }] } },
};
type Feed = keyof typeof feeds;
async function setup(page: Page, overrides: Partial<Record<Feed, unknown>> = {}) {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-pod-recovery' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
  await page.route('**/api/organizations/current', route => route.fulfill({ json: { organization: { id: 'test-org', name: 'Proof test organization', slug: 'proof-test', serviceTimezone: 'America/Chicago' } } }));
  const status: Record<Feed, number> = { 'Proof queue': 200, Drivers: 200, Vehicles: 200 };
  for (const name of Object.keys(feeds) as Feed[]) {
    const feed = feeds[name];
    await page.route(`**${feed.path}`, route => route.fulfill({ status: status[name], json: status[name] === 200 ? overrides[name] ?? feed.body : { message: 'Unavailable source' } }));
  }
  return status;
}

test('POD distinguishes an empty loaded queue from a filtered-out queue', async ({ page }) => {
  await setup(page, {
    'Proof queue': { routeRuns: [], routeRunStops: [], exceptions: [], dispatchReadiness: {} },
    Drivers: { drivers: [] },
    Vehicles: { vehicles: [] },
  });
  await page.goto('/pod?dataMode=live', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('0 of 0 proof records', { exact: true })).toBeVisible();
  await expect(page.getByText('The loaded route data does not contain any proof records.', { exact: true })).toBeVisible();
  await expect(page.getByText(/no stops match the current POD filters/i)).toHaveCount(0);
});

for (const source of Object.keys(feeds) as Feed[]) {
  test(`POD initial ${source} failure is not an empty queue`, async ({ page }) => {
    const status = await setup(page);
    status[source] = 503;
    await page.goto('/pod?dataMode=live', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('alert')).toContainText(`Affected sources: ${source}`);
    await expect(page.getByText('No proof records found', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('table')).toHaveCount(0);
    status[source] = 200;
    await page.getByRole('button', { name: 'Retry proof data' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('table')).toContainText('Proof test customer');
  });
}

for (const mode of ['light', 'dark']) {
  for (const width of [1536, 898, 390]) {
    test(`POD stale, detail and denied recovery ${width}px ${mode}`, async ({ page }) => {
      const status = await setup(page);
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.setViewportSize({ width, height: 900 });
      let detailStatus = 503;
      let hold = false;
      let release: (() => void) | undefined;
      await page.route('**/api/route-runs/proof-run', async route => {
        if (hold) await new Promise<void>(resolve => { release = resolve; });
        await route.fulfill({ status: detailStatus, json: detailStatus === 200 ? { routeRun: board.routeRuns[0], stops: board.routeRunStops, proofArtifacts: [] } : { message: 'Proof detail unavailable' } });
      });
      await page.goto('/pod?dataMode=live', { waitUntil: 'domcontentloaded' });
      const row = page.getByRole('row', { name: 'Select proof record proof-stop' });
      await expect(row).toBeVisible();
      await page.getByRole('checkbox', { name: 'Auto refresh proof records' }).uncheck();
      status.Drivers = 503;
      await page.getByRole('button', { name: 'Refresh POD records' }).click();
      const staleAlert = page.getByRole('alert').filter({ hasText: 'Proof refresh incomplete' });
      await expect(staleAlert).toContainText('Proof refresh incomplete');
      await expect(staleAlert).toContainText('Drivers: last loaded');
      await expect(row).toContainText('Proof Driver');
      await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeDisabled();
      await expect(page.getByText('POD records refreshed.', { exact: true })).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u6-pod-stale-${width}-${mode}.png` });
      status.Drivers = 200;
      await page.getByRole('button', { name: 'Retry proof data' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeEnabled();
      await expect(page.getByText('POD records refreshed.', { exact: true })).toBeVisible();
      await row.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('alert').filter({ hasText: 'Selected proof details' })).toBeVisible();
      await expect(page.getByText('POD records refreshed.', { exact: true })).toHaveCount(0);
      await expect(page.getByText('No photo artifact captured.', { exact: true })).toHaveCount(0);
      await expect(page.getByText('No proof artifacts captured.', { exact: true })).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u6-pod-detail-error-${width}-${mode}.png` });
      detailStatus = 200;
      await page.getByRole('button', { name: 'Retry proof details' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByText('No proof artifacts captured.', { exact: true })).toBeVisible();
      if (width < 900) await page.getByRole('button', { name: 'Back to proof queue' }).click();
      detailStatus = 403;
      await page.getByRole('button', { name: 'Refresh POD records' }).click();
      await expect(page.getByRole('heading', { name: 'Proof records unavailable' })).toBeVisible();
      await expect(row).toHaveCount(0);
      await expect(page.getByText('No proof artifacts captured.', { exact: true })).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u6-pod-denied-${width}-${mode}.png` });
      detailStatus = 200;
      hold = true;
      await page.getByRole('button', { name: 'Retry proof data' }).focus();
      await page.keyboard.press('Space');
      await expect.poll(() => Boolean(release)).toBe(true);
      await expect(row).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Retry proof data' })).toBeDisabled();
      release!();
      await expect(row).toBeVisible();
      if (width < 900) {
        await row.focus();
        await page.keyboard.press('Enter');
      }
      await expect(page.getByText('No proof artifacts captured.', { exact: true })).toBeVisible();
      await page.screenshot({ path: `.tmp/playwright/u6-pod-recovered-${width}-${mode}.png` });
    });
  }
}
