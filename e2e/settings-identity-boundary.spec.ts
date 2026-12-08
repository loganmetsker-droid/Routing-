import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) {
  for (const mode of ['light', 'dark']) {
    test(`identity policy is operator-managed, not a fake customer switch ${width} ${mode}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 960 });
      await preparePreviewSession(page, { role: 'owner' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.goto('/settings');
      await page.getByRole('button', { name: /^Identity(?:\s|$)/ }).click();

      await expect(page.getByText('SSO and MFA policies are managed by Trovan in WorkOS.', { exact: false })).toBeVisible();
      await expect(page.getByRole('switch', { name: 'Enforce SSO' })).toHaveCount(0);
      await expect(page.getByRole('switch', { name: 'Enforce MFA' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Save identity settings' })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`identity-${width}-${mode}.png`), fullPage: true });
    });
  }
}
