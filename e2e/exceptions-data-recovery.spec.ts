import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const feeds = {
  Exceptions: { path: '/api/exceptions', body: { exceptions: [{ id: 'recovery-exception', code: 'DELAY', message: 'Known recovery exception', status: 'OPEN', createdAt: '2026-09-15T12:00:00Z' }] } },
  'Route runs': { path: '/api/route-runs', body: { routeRuns: [] } },
};
type Feed = keyof typeof feeds;
async function setup(page: Page) {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-exception-recovery' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
  const status: Record<Feed, number> = { Exceptions: 200, 'Route runs': 200 };
  const reads: Record<Feed, number> = { Exceptions: 0, 'Route runs': 0 };
  const holds: Partial<Record<Feed, () => Promise<void>>> = {};
  for (const name of Object.keys(feeds) as Feed[]) {
    await page.route(`**${feeds[name].path}`, async route => {
      expect(route.request().method()).toBe('GET');
      reads[name]++;
      await holds[name]?.();
      await route.fulfill({ status: status[name], json: status[name] === 200 ? feeds[name].body : { message: 'Unavailable source' } });
    });
  }
  return { status, reads, holds };
}

for (const source of Object.keys(feeds) as Feed[]) {
  test(`Exceptions initial ${source} failure is not an empty queue`, async ({ page }) => {
    const { status } = await setup(page);
    status[source] = 503;
    await page.goto('/exceptions?dataMode=live', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('alert')).toContainText(`Affected sources: ${source}`);
    await expect(page.getByRole('button', { name: 'All 0', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New exception', exact: true })).toHaveCount(0);
    status[source] = 200;
    await page.getByRole('button', { name: 'Retry exception data' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'All 1', exact: true })).toBeVisible();
    await expect(page.locator('main')).toContainText('Known recovery exception');
  });
}

for (const mode of ['light', 'dark']) for (const width of [1536, 898, 390]) {
  test(`Exceptions cached failure and denied recovery ${width}px ${mode}`, async ({ page, context }) => {
    const { status, reads, holds } = await setup(page);
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/exceptions?dataMode=live', { waitUntil: 'domcontentloaded' });
    const acknowledge = page.getByRole('button', { name: 'Acknowledge', exact: true });
    const selectRow = page.locator('main li > .MuiListItemButton-root').first();
    if (width < 900) await selectRow.click();
    await expect(acknowledge).toBeEnabled();
    if (width < 900) await page.getByRole('button', { name: 'Back to exceptions' }).click();
    await page.getByRole('button', { name: 'New exception', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Dispatcher note').fill('Retained outage draft');
    const before = reads['Route runs'];
    status['Route runs'] = 503;
    await context.setOffline(true);
    await context.setOffline(false);
    await expect.poll(() => reads['Route runs']).toBeGreaterThan(before);
    await expect(dialog.getByRole('alert')).toContainText('Your draft is retained');
    await expect(dialog.getByLabel('Dispatcher note')).toHaveValue('Retained outage draft');
    await expect(dialog.getByRole('button', { name: 'Save routing constraint' })).toBeDisabled();
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    await dialog.getByRole('alert').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `.tmp/playwright/u8-exceptions-dialog-stale-${width}-${mode}.png` });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Exception refresh incomplete');
    await expect(page.getByRole('alert')).toContainText('Route runs: last loaded');
    await expect(page.locator('main')).toContainText('Known recovery exception');
    await expect(page.getByRole('button', { name: 'New exception', exact: true })).toBeDisabled();
    if (width < 900) await selectRow.click();
    await expect(acknowledge).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Resolve', exact: true })).toBeDisabled();
    await page.screenshot({ path: `.tmp/playwright/u8-exceptions-stale-${width}-${mode}.png` });
    status['Route runs'] = 200;
    status.Exceptions = 403;
    await page.getByRole('button', { name: 'Retry exception data' }).click();
    await expect(page.getByRole('heading', { name: 'Exceptions unavailable' })).toBeVisible();
    await expect(page.locator('main')).not.toContainText('Known recovery exception');
    await expect(acknowledge).toHaveCount(0);
    await page.screenshot({ path: `.tmp/playwright/u8-exceptions-denied-${width}-${mode}.png` });
    status.Exceptions = 200;
    let release: (() => void) | undefined;
    holds.Exceptions = () => new Promise<void>(resolve => { release = resolve; });
    await page.getByRole('button', { name: 'Retry exception data' }).focus();
    await page.keyboard.press('Space');
    await expect.poll(() => Boolean(release)).toBe(true);
    await expect(page.locator('main')).not.toContainText('Known recovery exception');
    await expect(page.getByRole('button', { name: 'Retry exception data' })).toBeDisabled();
    release!();
    await expect(acknowledge).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
    if (width < 900) await page.getByRole('button', { name: 'Back to exceptions' }).click();
    await expect(page.getByRole('button', { name: 'All 1', exact: true })).toBeVisible();
    await page.screenshot({ path: `.tmp/playwright/u8-exceptions-recovered-${width}-${mode}.png` });
  });
}
