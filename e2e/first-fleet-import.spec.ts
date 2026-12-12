import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

async function openImport(page: Page) {
  await preparePreviewSession(page, { role: 'dispatcher', resetPreviewState: false });
  await page.goto('/jobs?layout=list');
  await page.getByRole('button', { name: 'Import CSV', exact: true }).press('Enter');
  return page.getByRole('dialog', { name: 'Import Jobs', exact: true });
}

async function readPreviewJobs(page: Page) {
  return page.evaluate(() => (JSON.parse(localStorage.getItem('trovan-preview-state-v2') || '{}').jobs ?? []) as Array<{
    customerName: string; pickupLocation?: { lat: number; lng: number }; deliveryLocation?: { lat: number; lng: number };
  }>);
}

async function expectPreviewContrast(page: Page) {
  const preview = page.getByTestId('jobs-import-preview');
  const ratios = await preview.evaluate(element => {
    const brightness = (color: string) => (color.match(/[\d.]+/g) || []).slice(0, 3)
      .map(Number).map(channel => channel / 255)
      .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
    const surface = brightness(getComputedStyle(element).backgroundColor);
    return [...element.querySelectorAll('.MuiTypography-root')].map(text => {
      const foreground = brightness(getComputedStyle(text).color);
      return (Math.max(foreground, surface) + 0.05) / (Math.min(foreground, surface) + 0.05);
    });
  });
  expect(ratios.length).toBeGreaterThan(0);
  expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
}

test('imports the synthetic route-day CSV with coordinates and keeps them after reload', async ({ page }, info) => {
  const panel = await openImport(page);
  await page.locator('input[type="file"]').setInputFiles(resolve('e2e/fixtures/first-fleet-jobs.csv'));
  await expect(panel.getByText(/2 rows ready/)).toBeVisible();
  await expect(panel.getByText('Synthetic Stop Two')).toBeVisible();
  await expect(panel.getByText(/Coordinates supplied/)).toHaveCount(2);
  const button = panel.getByRole('button', { name: 'Import jobs', exact: true });
  await button.press('Enter');
  await expect(page.getByText('Imported 2 jobs into the operator queue.')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Synthetic Stop Two', { exact: true })).toBeVisible();
  expect((await readPreviewJobs(page)).filter(job => job.customerName.startsWith('Synthetic Stop')).map(job => ({
    name: job.customerName, deliveryLocation: job.deliveryLocation,
  })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: 'Synthetic Stop One', deliveryLocation: { lat: 39.1068, lng: -94.5704 } },
    { name: 'Synthetic Stop Two', deliveryLocation: { lat: 39.0839, lng: -94.5854 } },
  ]);
  for (const [name, width, height] of [['desktop', 1440, 960], ['tablet', 820, 1024], ['mobile', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.getByRole('button', { name: 'Import CSV', exact: true }).press('Enter');
    await page.locator('input[type="file"]').setInputFiles(resolve('e2e/fixtures/first-fleet-jobs.csv'));
    await expect(panel.getByText(/2 rows ready/)).toBeVisible();
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    await expectPreviewContrast(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await panel.screenshot({ path: info.outputPath(`manifest-import-${name}.png`) });
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
  }
});

test('a partial or out-of-range coordinate blocks the whole file before any jobs are created', async ({ page }, info) => {
  const panel = await openImport(page);
  const fileInput = page.locator('input[type="file"]');
  const button = panel.getByRole('button', { name: 'Import jobs', exact: true });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await page.getByRole('button', { name: 'Import CSV', exact: true }).press('Enter');
  for (const bad of ['39.1068,', '91,-94.5786']) {
    await fileInput.setInputFiles({ name: 'invalid-coordinates.csv', mimeType: 'text/csv',
      buffer: Buffer.from('customerName,deliveryAddress,deliveryLat,deliveryLng\n' +
        'Valid Synthetic Row,Fixture Road,39.0839,-94.5854\nInvalid Synthetic Row,Fixture Road,' + bad) });
    await expect(panel.getByRole('alert').filter({ hasText: /Job 2.*delivery coordinates/ })).toBeVisible();
    await expect(button).toBeDisabled();
    expect((await readPreviewJobs(page)).some(job => job.customerName.endsWith('Synthetic Row'))).toBe(false);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.screenshot({ path: info.outputPath('manifest-import-error-dark.png') });
  await fileInput.setInputFiles({ name: 'repaired.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify([{
    customerName: 'Valid Synthetic Row', deliveryAddress: 'Fixture delivery', pickupAddress: 'Fixture depot',
    deliveryLocation: { lat: 39.1068, lng: -94.5704 }, pickupLocation: { lat: 39.0997, lng: -94.5786 },
  }])) });
  await expect(panel.getByText(/1 row ready/)).toBeVisible();
  await expectPreviewContrast(page);
  await panel.screenshot({ path: info.outputPath('manifest-import-ready-dark.png') });
  await button.press('Enter');
  await expect(page.getByText('Imported 1 job into the operator queue.')).toBeVisible();
  expect((await readPreviewJobs(page)).find(job => job.customerName === 'Valid Synthetic Row')).toMatchObject({
    deliveryLocation: { lat: 39.1068, lng: -94.5704 }, pickupLocation: { lat: 39.0997, lng: -94.5786 },
  });
});

test('a dispatcher can download and preview the actual starter template without creating a job', async ({ page }, info) => {
  const dialog = await openImport(page);
  const before = await readPreviewJobs(page);
  const details = dialog.locator('summary');
  await details.press('Enter');
  await expect(dialog.getByText(/Supply deliveryLat and deliveryLng together/)).toBeVisible();
  const ready = page.waitForEvent('download');
  await dialog.getByRole('link', { name: 'Download CSV template' }).press('Enter');
  const file = await ready;
  expect(file.suggestedFilename()).toBe('trovan-job-import-template.csv');
  const copy = info.outputPath('downloaded-template.csv');
  await file.saveAs(copy);
  await page.locator('input[type=file]').setInputFiles(copy);
  await expect(dialog.getByText(/2 rows ready/)).toBeVisible();
  for (const name of ['Synthetic Stop One', 'Synthetic Stop Two']) {
    await expect(dialog.getByText(name, { exact: true })).toBeVisible();
  }
  await expect(dialog.getByRole('button', { name: 'Import jobs', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await readPreviewJobs(page)).toEqual(before);
});
