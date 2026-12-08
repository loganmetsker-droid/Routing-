import { test, expect } from '@playwright/test';

for (const width of [320, 390, 898, 1340]) {
  test(`visitor can follow the sample route using keyboard or touch at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    const story = page.getByRole('region', { name: 'Interactive sample delivery route' });
    const steps = story.getByRole('radio');
    await expect(steps).toHaveCount(3);
    await expect(story.getByText('Illustrative route')).toBeVisible();
    await expect(steps.nth(0)).toBeChecked();
    await expect(story.getByText('07:10')).toBeVisible();
    await steps.first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(steps.nth(1)).toBeChecked();
    await expect(story.getByText('09:25')).toBeVisible();
    await expect(story.getByText(/running late/)).toBeVisible();
    await story.locator('label').filter({ hasText: 'Deliver' }).click();
    await expect(steps.nth(2)).toBeChecked();
    await expect(story.getByText('10:40')).toBeVisible();
    await expect(story.getByText(/records the handoff/)).toBeVisible();
    await expect(story.getByText(/running late/)).toHaveCount(0);
    await page.keyboard.press('ArrowRight');
    await expect(steps.first()).toBeChecked();
    await expect(story.getByText('07:10')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
