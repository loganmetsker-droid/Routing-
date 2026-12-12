import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`POD details preserve queue context ${width}px ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/pod', { waitUntil: 'domcontentloaded' });
    await page.getByRole('combobox', { name: 'Status', exact: true }).click();
    await page.getByRole('option', { name: 'Evidence missing', exact: true }).click();
    const row = page.getByRole('row', { name: /^Select proof record / }).first();
    await expect(row).toBeVisible();
    const routeLabel = (await row.getByRole('cell').nth(4).innerText()).trim();
    await row.scrollIntoViewIfNeeded();
    await row.focus();
    const before = await row.boundingBox();
    await page.keyboard.press('Enter');
    const detail = page.getByRole('dialog', { name: 'Proof details', exact: true });
    if (width >= 900) {
      await expect(detail).toHaveCount(0);
      await expect(page.getByRole('link', { name: `Open route run ${routeLabel}` })).toBeVisible();
      await page.screenshot({ path: `.tmp/playwright/u9-pod-detail-${width}-${mode}.png` });
      return;
    }
    await expect(detail).toBeVisible();
    await expect(detail.getByRole('link', { name: `Open route run ${routeLabel}` })).toBeVisible();
    await expect(detail.getByRole('button', { name: 'Back to proof queue' })).toBeFocused();
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: `.tmp/playwright/u9-pod-detail-${width}-${mode}.png` });
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveText('Evidence missing');
    await expect(row).toBeFocused();
    const after = await row.boundingBox();
    expect(Math.abs((before?.y ?? 0) - (after?.y ?? 0))).toBeLessThan(3);
    await page.keyboard.press('Space');
    await expect(detail).toBeVisible();
    await detail.getByRole('button', { name: 'Back to proof queue' }).click();
    await expect(detail).toHaveCount(0);
    await expect(row).toBeFocused();
    await page.keyboard.press('Enter');
    await detail.getByRole('button', { name: 'Clear POD selection' }).click();
    await expect(detail).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveText('Evidence missing');
  });
}
