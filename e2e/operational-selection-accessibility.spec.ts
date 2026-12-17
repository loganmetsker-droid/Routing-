import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test.beforeEach(async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
});

for (const width of [1536, 898, 390]) {
  test(`operational selections have independent controls at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/dispatch');
    const cards = page.locator('[data-testid^="dispatch-route-card-"]');
    await expect(cards).toHaveCount(3);
    const card = cards.last();
    const select = card.getByRole('button', { name: /^Select / });
    await select.focus();
    await page.keyboard.press('Space');
    await expect(select).toHaveAttribute('aria-pressed', 'true');
    await expect(cards.locator('[role="button"] button')).toHaveCount(0);
    for (const progress of await page.getByRole('progressbar').all()) {
      await expect(progress).toHaveAttribute('aria-label', /\S/);
    }
    await page.screenshot({ path: `.tmp/playwright/u8-dispatch-${width}.png`, fullPage: true });
    for (const route of ['/tracking', '/exceptions']) {
      await page.goto(route);
      const rows = page.locator('main li > .MuiListItemButton-root');
      await expect(rows.first()).toBeVisible();
      await rows.last().focus();
      await page.keyboard.press('Enter');
      await expect(rows.last()).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('main ul > :not(li):not(script):not(template)')).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u8-${route.slice(1)}-${width}.png`, fullPage: true });
    }
  });
}
