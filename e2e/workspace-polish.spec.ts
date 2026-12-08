import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const sections = ['customers', 'drivers', 'vehicles', 'analytics', 'tracking', 'pod', 'exceptions', 'settings', 'academy'];
test.beforeEach(async ({ page }) => preparePreviewSession(page, { role: 'dispatcher' }));
for (const section of sections) {
  test(`${section} supports dark surfaces`, async ({ page }) => {
    await page.goto(`/${section}`);
    await page.getByRole('button', { name: 'Switch to dark mode' }).click();
    await expect(page.locator('.workspace-polish')).toHaveAttribute('data-color-mode', 'dark');
    await page.screenshot({ path: `.tmp/playwright/workspace-${section}-dark.png` });
  });
}
for (const width of [1536, 898, 390]) {
  for (const section of sections) {
    test(`${section} polished at ${width}px`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/${section}`);
      const workspace = page.locator(`.workspace-polish[data-section="${section}"]`);
      await expect(workspace).toBeVisible();
      await expect(workspace.locator('.MuiTypography-root').first()).toBeVisible();
      await expect(workspace).not.toContainText('Loading');
      await expect(workspace.locator('.MuiTypography-root').first()).toHaveCSS('font-family', /Instrument Sans/);
      if (section === 'tracking') {
        await expect(workspace.locator('.leaflet-container')).toHaveCSS('overflow', 'hidden');
        await expect(workspace.locator('.leaflet-control-attribution')).toBeVisible();
      }
      const overflow = await page.evaluate(() => {
        const root = document.querySelector('.workspace-polish')!;
        return [...root.querySelectorAll('button,input,select')].filter(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.right > innerWidth + 2 && !el.closest('.MuiTableContainer-root') && !el.closest('.MuiTabs-scroller');
        }).map(el => el.textContent || el.getAttribute('placeholder') || el.tagName);
      });
      expect(overflow).toEqual([]);
      await page.screenshot({ path: `.tmp/playwright/workspace-${section}-${width}.png` });
      expect(errors).toEqual([]);
    });
  }
}
