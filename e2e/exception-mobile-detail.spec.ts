import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`Exception details retain filtered queue ${width}px ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/exceptions', { waitUntil: 'domcontentloaded' });
    const detail = page.getByRole('dialog', { name: 'Exception details', exact: true });
    await expect(detail).toHaveCount(0);
    const openFilter = page.getByRole('button', { name: /^Open \d+$/ });
    await openFilter.click();
    const row = page.locator('main li > .MuiListItemButton-root').first();
    await expect(row).toBeVisible();
    const message = await row.locator('p').nth(1).innerText();
    await row.scrollIntoViewIfNeeded();
    await row.focus();
    const before = await row.boundingBox();
    await page.keyboard.press('Enter');
    if (width >= 900) {
      await expect(detail).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Acknowledge', exact: true })).toBeVisible();
      await page.screenshot({ path: `.tmp/playwright/u9-exception-detail-${width}-${mode}.png` });
      return;
    }
    await expect(detail).toContainText(message);
    await expect(detail.getByRole('button', { name: 'Back to exceptions' })).toBeFocused();
    await expect(detail.getByRole('button', { name: 'Acknowledge', exact: true })).toBeEnabled();
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: `.tmp/playwright/u9-exception-detail-${width}-${mode}.png` });
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect(openFilter).toHaveAttribute('aria-pressed', 'true');
    const after = await row.boundingBox();
    expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(3);
    await page.keyboard.press('Space');
    await expect(detail).toContainText(message);
    await detail.getByRole('button', { name: 'Back to exceptions' }).click();
    await expect(detail).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect(openFilter).toHaveAttribute('aria-pressed', 'true');
  });
}
