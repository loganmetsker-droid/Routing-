import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test.beforeEach(async ({ page }) => preparePreviewSession(page, { role: 'dispatcher' }));

for (const width of [1536, 898, 390]) {
  test(`Jobs prioritizes the list at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width, height: 778 });
    await page.goto('/jobs?layout=list');
    await expect(page.getByRole('button', { name: 'New Job', exact: true })).toBeVisible();
    await expect(page.getByTestId('jobs-inspector')).toHaveCount(0);
    await expect(page.getByTestId('jobs-bulk-bar')).toHaveCount(0);
    await expect(page.getByRole('combobox')).toHaveCount(0);
    const first = page.getByRole('row', { name: /^View job/ }).first();
    await expect(first).toBeVisible();
    expect((await first.boundingBox())!.y).toBeLessThan(520);
    if (width === 390) expect((await first.boundingBox())!.height).toBeLessThan(260);
    await expect(page.getByRole('textbox', { name: 'Search jobs', exact: true })).toHaveCSS('font-size', '14px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `.tmp/playwright/jobs-polish-${width}.png` });
    await first.focus();
    await first.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Job details' })).toBeVisible();
    await expect(page.getByTestId('jobs-inspector')).toContainText('Jane & Sons Bakery');
    await expect(page.getByTestId('jobs-bulk-bar')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close details' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('checkbox', { name: /^Select job/ }).first().check();
    await expect(page.getByTestId('jobs-bulk-bar')).toBeVisible();
    await expect(page.getByTestId('jobs-bulk-bar').getByRole('button', { name: 'Batch Assign' })).toBeEnabled();
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await expect(page.getByTestId('jobs-bulk-bar')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('search, filters and empty state work without hiding active filters', async ({ page }) => {
  await page.goto('/jobs?layout=list');
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const filters = page.getByRole('dialog', { name: 'Filter jobs' });
  await expect(filters.getByRole('combobox')).toHaveCount(6);
  await filters.getByRole('combobox', { name: /^Priority/ }).click();
  await page.getByRole('option', { name: 'Urgent', exact: true }).click();
  await filters.getByRole('button', { name: 'Show jobs' }).click();
  await expect(page.getByRole('button', { name: 'Filters (1)', exact: true })).toBeVisible();
  await expect(page.getByTestId('jobs-table-panel')).toContainText('urgent');
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search jobs', exact: true }).fill('no-such-job-xyz');
  await expect(page.getByText('No jobs match this queue view')).toBeVisible();
  await expect(page.getByText('Showing 0 - 0 of 54 jobs')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.getByRole('row', { name: /^View job/ })).toHaveCount(54);
});

test('creation, import and saved views stay available', async ({ page }) => {
  await page.goto('/jobs?layout=list');
  for (const [button, title] of [['New Job', 'Create Job'], ['Import CSV', 'Import Jobs'], ['Saved Views', 'Saved Views']]) {
    await page.getByRole('button', { name: button, exact: true }).click();
    await expect(page.getByRole('dialog', { name: title, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

test('Jobs import rejects oversized batches before submitting any job', async ({ page }) => {
  await page.goto('/jobs?layout=list');
  await page.getByRole('button', { name: 'Import CSV', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import Jobs', exact: true });
  const rows = Array.from({ length: 26 }, (_, index) => `Customer ${index},${index} Main St`);
  await page.locator('input[type="file"]').setInputFiles({
    name: 'too-many.csv', mimeType: 'text/csv',
    buffer: Buffer.from(`customerName,deliveryAddress\n${rows.join('\n')}`),
  });
  await expect(dialog.getByText('Import at most 25 jobs at a time. Split this file into smaller batches.'))
    .toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Import jobs', exact: true })).toBeDisabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'too-large.csv', mimeType: 'text/csv', buffer: Buffer.alloc(512 * 1024 + 1, 'x'),
  });
  await expect(dialog.getByText('Import files must be 512 KB or smaller. Split large imports into reviewed batches.'))
    .toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Import jobs', exact: true })).toBeDisabled();
  await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
  await page.screenshot({ path: '.tmp/playwright/jobs-import-rejected-desktop.png' });
  await page.setViewportSize({ width: 390, height: 778 });
  await expect(dialog.getByText('Import files must be 512 KB or smaller. Split large imports into reviewed batches.'))
    .toBeVisible();
  await page.screenshot({ path: '.tmp/playwright/jobs-import-rejected-mobile.png' });
});

test('Jobs keeps readable surfaces in dark mode', async ({ page }) => {
  await page.goto('/jobs?layout=list');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(page.getByTestId('jobs-table-panel')).toHaveCSS('background-color', 'rgb(32, 34, 37)');
  await page.screenshot({ path: '.tmp/playwright/jobs-polish-dark.png' });
});
