import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`shell navigation announces the current page and keyboard skip reaches content ${width}px ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/customers', { waitUntil: 'domcontentloaded' });
    const skip = page.getByRole('link', { name: 'Skip to main content', exact: true });
    // Wait for the client-rendered shell before sending the first keystroke.
    // DOMContentLoaded alone can fire before React mounts the first tab stop.
    await expect(page.getByRole('heading', { name: 'Customers', exact: true })).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await expect(skip).toBeVisible();
    await expect(skip).toBeInViewport();
    await page.keyboard.press('Enter');
    await expect(page.locator('main#main-content')).toBeFocused();
    if (width < 900) {
      await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    }
    const navigation = page.getByRole('navigation', { name: 'Primary navigation', exact: true });
    await expect(navigation).toHaveCount(1);
    await expect(navigation.getByRole('link', { name: 'Customers', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(navigation.getByRole('link', { name: 'Jobs', exact: true })).not.toHaveAttribute('aria-current');
    await page.screenshot({ path: `.tmp/playwright/u10-shell-navigation-${width}-${mode}.png`, fullPage: true });
  });
}

for (const width of [898, 390]) for (const mode of ['light', 'dark']) {
  test(`mobile navigation contains focus and dismisses predictably ${width}px ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => {
      localStorage.setItem('trovan.theme.mode', value);
      localStorage.setItem('trovan.shell.sidebarCollapsed', '1');
    }, mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/customers', { waitUntil: 'domcontentloaded' });
    const trigger = page.getByRole('button', { name: 'Open navigation', exact: true });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const drawer = page.getByRole('dialog', { name: 'Navigation', exact: true });
    await expect(drawer).toBeVisible();
    const close = drawer.getByRole('button', { name: 'Close navigation', exact: true });
    await expect(close).toBeFocused();
    const lastLink = drawer.getByRole('link', { name: 'Academy', exact: true });
    await lastLink.focus();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(lastLink).toBeFocused();
    await page.screenshot({ path: `.tmp/playwright/u10-mobile-navigation-${width}-${mode}.png`, animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await page.keyboard.press('Enter');
    await close.click();
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(drawer).toBeVisible();
    await page.mouse.click(width - 10, 450);
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Enter');
    await drawer.getByRole('link', { name: 'Jobs', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/jobs$/);
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(drawer).toBeVisible();
    await page.setViewportSize({ width: 1536, height: 900 });
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Expand sidebar', exact: true })).toBeVisible();
    await page.setViewportSize({ width, height: 900 });
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
}
