import { expect, test } from '@playwright/test';

for (const width of [320, 390, 898, 1340]) {
  test(`buyer can inspect a sample plan and reach sales or sign-in at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    const main = page.getByRole('main');
    const open = main.getByRole('button', { name: 'Enlarge route planning preview' });
    await expect(page.locator('header').getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    await expect(page.locator('header').getByRole('link', { name: 'Sign in' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await open.focus();
    await page.keyboard.press('Enter');
    const preview = page.getByRole('dialog', { name: 'Route planning preview' });
    await expect(preview).toBeVisible();
    await expect.poll(() => preview.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1050);
    const region = preview.getByRole('region', { name: 'Scrollable route planning screenshot' });
    await region.focus();
    if (width <= 390) {
      expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
      await page.keyboard.press('ArrowLeft');
      await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBe(0);
      await expect(region).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
    await main.getByRole('button', { name: 'Talk to us' }).click();
    await expect(page.getByRole('dialog').getByRole('combobox', { name: /Request type/i })).toContainText('Implementation planning');
    await page.keyboard.press('Escape');
    await main.getByRole('link', { name: 'Compare plans and estimate costs' }).click();
    await expect(page).toHaveURL(/[/]pricing$/);
    await expect(page.getByRole('heading', { name: 'Launch', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Scale', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Enterprise', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Request enterprise security review' }).click();
    await expect(page.getByRole('dialog').getByRole('combobox', { name: /Request type/i })).toContainText('Security review');
  });
}
