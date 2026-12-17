import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const mode of ['light', 'dark']) {
  for (const width of [1536, 898, 390]) {
    test(`route totals support keyboard scrolling at ${width}px in ${mode}`, async ({ page }) => {
      await preparePreviewSession(page, { role: 'dispatcher' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/routing', { waitUntil: 'domcontentloaded' });
      const totals = page.getByRole('region', { name: 'Route totals', exact: true });
      await expect(totals).toBeVisible();
      await totals.focus();
      await expect(totals).toBeFocused();
      const dimensions = await totals.evaluate(node => ({
        width: node.clientWidth, content: node.scrollWidth,
        outline: getComputedStyle(node).outlineStyle,
      }));
      expect(dimensions.outline).toBe('solid');
      if (dimensions.content > dimensions.width) {
        await page.keyboard.press('ArrowRight');
        await expect.poll(() => totals.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
        await page.keyboard.press('End');
        await page.keyboard.press('ArrowLeft');
      }
      await expect(totals.getByText('Est. labor', { exact: true })).toHaveCount(1);
      await page.screenshot({ path: `.tmp/playwright/u10-scroll-${width}-${mode}.png` });
      await page.keyboard.press('Tab');
      await expect(totals).not.toBeFocused();
    });
  }
}
