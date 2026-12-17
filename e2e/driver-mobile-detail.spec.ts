import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`driver details preserve directory context ${width} ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/drivers', { waitUntil: 'domcontentloaded' });
    const search = page.getByPlaceholder('Search drivers...');
    await search.fill('Anna');
    const row = page.getByRole('row', { name: 'Select driver Anna Quinn' });
    await row.scrollIntoViewIfNeeded();
    await row.focus();
    const before = await row.boundingBox();
    await page.keyboard.press('Enter');
    const detail = page.getByRole('dialog', { name: 'Driver details', exact: true });
    if (width >= 900) {
      await expect(detail).toHaveCount(0);
      await expect(page.getByText(/^Profile completeness \d+%$/)).toBeVisible();
      await page.screenshot({ path: `.tmp/playwright/u5-driver-detail-${width}-${mode}.png` });
      return;
    }
    await expect(detail).toBeVisible();
    await expect(detail.getByText('Anna Quinn', { exact: true })).toBeVisible();
    await expect(detail.getByRole('button', { name: 'Back to drivers' })).toBeFocused();
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: `.tmp/playwright/u5-driver-detail-${width}-${mode}.png` });
    await detail.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Edit Driver', exact: true });
    await expect(editor.getByLabel('First name', { exact: true })).toHaveValue('Anna');
    await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
    await page.screenshot({ path: `.tmp/playwright/u5-driver-detail-editor-${width}-${mode}.png` });
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(detail).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(search).toHaveValue('Anna');
    await expect(row).toBeFocused();
    const after = await row.boundingBox();
    expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(3);
    await page.keyboard.press('Space');
    await expect(detail).toBeVisible();
    await detail.getByRole('button', { name: 'Back to drivers' }).click();
    await expect(detail).toHaveCount(0);
    await expect(row).toBeFocused();
  });
}
