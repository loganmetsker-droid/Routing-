import { test, expect } from '@playwright/test';

for (const width of [320, 390, 898, 1340]) {
  test(`visitor can follow the sample route using keyboard or touch at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const providers: string[] = [];
    page.on('request', req => {
      if (/arcgis|esri|openstreetmap|\/tile\//i.test(req.url())) providers.push(req.url());
    });
    await page.goto('/');
    const story = page.getByRole('region', { name: 'Interactive sample delivery route' });
    const steps = story.getByRole('radio');
    await expect(steps).toHaveCount(3);
    await expect(steps.nth(1)).toBeChecked();
    await expect(story.getByText('Sample fleet · Dispatch')).toBeVisible();
    await expect(story.getByRole('img', { name: /18 minutes late/ })).toHaveAttribute('src', '/marketing/fleet-dispatch.png');
    if (width < 600) await expect(story.getByText(/DEN-331 arrived 18 minutes late/)).toBeVisible();
    const enlarge = story.getByRole('button', { name: 'Enlarge Dispatch example' });
    await enlarge.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Sample fleet · Dispatch' });
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1050);
    if (width <= 390) {
      const region = dialog.getByRole('region', { name: 'Scrollable sample workspace' });
      await region.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
      await page.keyboard.press('ArrowLeft');
      await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBe(0);
      await expect(region).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(enlarge).toBeFocused();
    await steps.nth(1).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(steps.nth(0)).toBeChecked();
    await expect(story.getByText('Sample fleet · Plan')).toBeVisible();
    await story.locator('label').filter({ hasText: 'Deliver' }).click();
    await expect(steps.nth(2)).toBeChecked();
    await expect(steps.nth(2)).toBeFocused();
    await expect(story.getByText('Sample fleet · Deliver')).toBeVisible();
    await expect(story.locator('img')).toHaveAttribute('src', '/marketing/fleet-delivery.png');
    await expect.poll(() => story.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await page.keyboard.press('ArrowRight');
    await expect(steps.first()).toBeChecked();
    await expect(steps.first()).toBeFocused();
    await expect(story.locator('img')).toHaveAttribute('src', '/marketing/fleet-planning.png');
    await page.keyboard.press('ArrowLeft');
    await expect(steps.last()).toBeChecked();
    await expect(steps.last()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(steps.first()).toBeChecked();
    await expect.poll(() => story.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    expect(providers).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test.describe('public navigation without scripts', () => {
  test.use({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  test('offers product, pricing, security and contact without the app bundle', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'From depot to doorstep.' })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Explore Trovan' });
    for (const [name, href] of [['Product', '/platform'], ['Pricing', '/pricing'], ['Security', '/security'], ['Talk to us', 'mailto:sales@trytrovan.com']]) {
      const link = nav.getByRole('link', { name });
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute('href', href);
    }
  });
});
