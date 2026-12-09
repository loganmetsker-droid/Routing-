import { expect, test } from '@playwright/test';

for (const width of [1536, 898, 390]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`WorkOS callback rejection and keyboard retry ${width} ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let exchanges = 0;
      await page.route('**/api/auth/workos/callback', route => { exchanges++; return route.abort(); });
      await page.goto('/auth/callback?code=synthetic-untrusted&state=other-browser');
      await expect(page.getByRole('alert')).toContainText('does not match this browser');
      await expect(page).toHaveURL(/\/auth\/callback$/);
      expect(exchanges).toBe(0);
      await page.screenshot({ path: `.tmp/playwright/workos-local/workos-callback-${width}-${colorScheme}.png`, fullPage: true });
      await page.getByRole('button', { name: 'Return to sign in' }).focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/\/login$/);
      expect(errors).toEqual([]);
    });
  }
}
