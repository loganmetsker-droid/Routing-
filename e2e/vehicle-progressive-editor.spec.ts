import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`vehicle advanced fields persist while collapsed ${width} ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/vehicles', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Add Vehicle', exact: true }).click();
    const editor = page.getByRole('dialog');
    const advanced = editor.locator('summary').filter({ hasText: 'Advanced routing constraints' });
    await expect(editor.getByLabel('Interior length (in)', { exact: true })).not.toBeVisible();
    await editor.getByLabel('Make', { exact: true }).fill('Progressive');
    await editor.getByLabel('Model', { exact: true }).fill('Test Van');
    await editor.getByLabel('License plate', { exact: true }).fill('PROGRESSIVE-TEST');
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    await advanced.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `.tmp/playwright/u5-vehicle-basic-${width}-${mode}.png` });
    await advanced.focus();
    await page.keyboard.press('Enter');
    await editor.getByLabel('Interior length (in)', { exact: true }).fill('240');
    await editor.getByLabel('Vehicle features', { exact: true }).fill('liftgate, pallet jack');
    await editor.getByRole('button', { name: 'Add rule', exact: true }).click();
    await editor.getByLabel('Rule name', { exact: true }).fill('Protect cargo');
    await editor.getByLabel('Instruction', { exact: true }).fill('Use corner protectors.');
    await editor.getByLabel('Interior length (in)', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `.tmp/playwright/u5-vehicle-advanced-${width}-${mode}.png` });
    await advanced.focus();
    await page.keyboard.press('Space');
    await expect(editor.getByLabel('Interior length (in)', { exact: true })).not.toBeVisible();
    await editor.getByRole('button', { name: 'Save Vehicle', exact: true }).click();
    await expect(editor).toHaveCount(0);
    const row = page.getByRole('row').filter({ hasText: 'PROGRESSIVE-TEST' });
    await row.getByRole('button', { name: /Edit/ }).click();
    await expect(editor.getByLabel('Interior length (in)', { exact: true })).not.toBeVisible();
    await advanced.focus();
    await page.keyboard.press('Enter');
    await expect(editor.getByLabel('Interior length (in)', { exact: true })).toHaveValue('240');
    await expect(editor.getByLabel('Vehicle features', { exact: true })).toHaveValue('liftgate, pallet jack');
    await expect(editor.getByLabel('Rule name', { exact: true })).toHaveValue('Protect cargo');
    await expect(editor.getByLabel('Instruction', { exact: true })).toHaveValue('Use corner protectors.');
  });
}
