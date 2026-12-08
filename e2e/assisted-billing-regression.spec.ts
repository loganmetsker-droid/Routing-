import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const captures = path.join(process.cwd(), '.tmp/playwright/assisted-billing');

for (const width of [1536, 898, 390]) {
  for (const mode of ['light', 'dark']) {
    test(`assisted billing remains read-only, ${width}px ${mode}`, async ({ page }) => {
      test.setTimeout(30_000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setViewportSize({ width, height: 960 });
      await preparePreviewSession(page, { role: 'owner' });
      await page.goto('/settings');
      await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toHaveCount(1);
      await expect(page.locator('header').getByText('Workspace', { exact: true })).toBeVisible();
      const billing = page.getByRole('button', { name: /^Billing(?:\s|$)/ });
      await expect(billing).toBeVisible();
      const settingsNavigation = page.getByRole('navigation', { name: 'Settings sections' });
      await expect(settingsNavigation).toBeVisible();
      if (width < 1200) {
        expect(await settingsNavigation.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThan(360);
      }
      await billing.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByText('Billing readiness', { exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toHaveCount(1);
      if (mode === 'dark') await page.getByRole('button', { name: 'Switch to dark mode' }).click();
      await expect(page.getByText(/Public checkout and automated entitlements stay disabled/)).toBeVisible();
      await expect(page.getByText('Intentionally off', { exact: true })).toBeVisible();
      await expect(page.getByText(/\$399\/month/)).toBeVisible();
      await expect(page.getByText(/\$899\/month/)).toBeVisible();
      await expect(page.getByRole('button', { name: /subscribe|checkout|pay now/i })).toHaveCount(0);
      await expect(page.locator('input[autocomplete="cc-number"], iframe[src*="stripe"]')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      expect(errors).toEqual([]);
      await page.keyboard.press('Tab');
      await page.getByText('Billing readiness', { exact: true }).evaluate(element => element.scrollIntoView({ block: 'start' }));
      mkdirSync(captures, { recursive: true });
      await page.screenshot({ path: path.join(captures, `billing-${width}-${mode}.png`), fullPage: true, animations: 'disabled' });
    });
  }
}
