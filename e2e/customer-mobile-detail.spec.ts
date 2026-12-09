import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [898, 390]) for (const mode of ['light', 'dark']) {
  test(`customer detail returns to directory context ${width} ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/customers', { waitUntil: 'domcontentloaded' });
    const search = page.getByPlaceholder('Search customers...');
    await search.fill('Jane');
    const row = page.getByRole('row', { name: 'Select customer Jane & Sons Bakery' });
    await row.scrollIntoViewIfNeeded();
    await row.focus();
    const before = await row.boundingBox();
    await page.keyboard.press('Enter');
    const detail = page.getByRole('dialog', { name: 'Customer details', exact: true });
    await expect(detail).toBeVisible();
    await expect(detail.getByText('Jane & Sons Bakery', { exact: true })).toBeVisible();
    await expect(detail.getByRole('button', { name: 'Back to customers' })).toBeFocused();
    await expect(page.locator('.MuiDialog-container').first()).toHaveCSS('opacity', '1');
    await page.screenshot({ path: `.tmp/playwright/u4-customer-mobile-detail-${width}-${mode}.png` });
    await detail.getByRole('button', { name: 'Edit customer', exact: true }).click();
    const editor = page.getByRole('dialog').filter({ has: page.getByLabel('Customer name', { exact: true }) });
    await expect(editor.getByLabel('Customer name', { exact: true })).toHaveValue('Jane & Sons Bakery');
    await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
    await page.screenshot({ path: `.tmp/playwright/u4-customer-mobile-editor-${width}-${mode}.png` });
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(detail).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(search).toHaveValue('Jane');
    await expect(row).toBeFocused();
    const after = await row.boundingBox();
    expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(3);
    await page.keyboard.press('Space');
    await expect(detail).toBeVisible();
    await detail.getByRole('button', { name: 'Back to customers' }).click();
    await expect(detail).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect(search).toHaveValue('Jane');
  });
}
