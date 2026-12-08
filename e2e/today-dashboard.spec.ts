import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test.beforeEach(async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
});

for (const width of [1536, 1280, 1024, 898, 390]) {
  test(`Today layout and navigation at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1024 });
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
    await expect(page.locator('.today-dashboard')).toHaveCSS('font-family', /Instrument Sans/);
    await expect(page.getByRole('heading', { name: 'Needs attention', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Route progress', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'On the road', exact: true })).toBeVisible();
    const routeTable = page.getByRole('region', { name: 'Route progress table' });
    await expect(routeTable.getByText('Ready for dispatch', { exact: true })).toHaveClass(/success/);
    await expect(routeTable.getByText('Ready for dispatch', { exact: true })).toHaveCSS('color', 'rgb(24, 124, 59)');
    await expect(routeTable.getByText('Needs attention', { exact: true })).toHaveClass(/danger/);
    await expect(routeTable.getByText('Needs attention', { exact: true })).toHaveCSS('color', 'rgb(173, 48, 37)');
    await expect(routeTable.getByRole('button').first()).toHaveCSS('color', 'rgb(51, 65, 85)');
    await expect(routeTable.getByRole('button').first()).toHaveCSS('font-weight', '500');
    const overviewMap = page.locator('.today-map-panel [data-map-presentation="detailed"]');
    await expect(overviewMap).toBeVisible();
    await expect(overviewMap.getByRole('button', { name: 'Clean', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(overviewMap.locator('img.leaflet-tile').first()).toHaveAttribute('src', /World_Topo_Map/);
    await expect(overviewMap.locator('.leaflet-control-attribution')).toBeVisible();
    await expect(page.locator('.today-overview')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(page.locator('.today-overview')).toHaveCSS('background-image', 'none');
    await expect(page.locator('.today-overview')).toHaveCSS('color', 'rgb(16, 28, 44)');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (width === 390) {
      await page.getByRole('button', { name: 'Open navigation' }).click();
      await expect(page.getByRole('link', { name: 'Today', exact: true })).toBeVisible();
      await page.getByRole('link', { name: 'Today', exact: true }).click();
      await expect(page.getByRole('link', { name: 'Today', exact: true })).toBeHidden();
    }
    await page.screenshot({ path: `.tmp/playwright/today-dashboard-${width}.png`, fullPage: true });
    await page.locator('.today-map-panel').screenshot({ path: `.tmp/playwright/today-overview-map-${width}.png` });
    await page.locator('.today-progress-panel').screenshot({ path: `.tmp/playwright/today-route-progress-${width}.png` });
    await page.getByRole('button', { name: 'Open dispatch', exact: true }).click();
    await expect(page).toHaveURL(/\/dispatch$/);
    expect(errors).toEqual([]);
  });
}

test('attention, route details, and preserved reports remain reachable', async ({ page }) => {
  await page.goto('/dashboard');
  await page.getByRole('button', { name: 'Review exceptions', exact: true }).click();
  await expect(page).toHaveURL(/\/exceptions$/);
  await page.goto('/dashboard');
  const firstRoute = page.getByRole('region', { name: 'Route progress table' }).getByRole('button').first();
  await firstRoute.click();
  await expect(page).toHaveURL(/\/route-runs\//);
  await page.goto('/dashboard');
  await page.getByRole('button', { name: 'Show operational reports & setup' }).click();
  await expect(page.getByTestId('operations-dashboard-reports')).toBeVisible();
  await expect(page.getByTestId('assisted-pilot-checklist')).toBeVisible();
  await page.getByRole('button', { name: 'Hide operational reports & setup' }).click();
  await expect(page.getByTestId('operations-dashboard-reports')).toHaveCount(0);
});

test('dashboard shares planner map preferences and supports dark mode', async ({ page }) => {
  await page.goto('/routing');
  await page.getByRole('button', { name: 'Satellite', exact: true }).click();
  await page.goto('/dashboard');
  await expect(page.locator('.today-map-panel').getByRole('button', { name: 'Satellite', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await page.screenshot({ path: '.tmp/playwright/today-dashboard-dark.png' });
  await page.getByRole('button', { name: 'Open map', exact: true }).click();
  await expect(page).toHaveURL(/\/tracking$/);
  await page.goto('/routing');
  await expect(page.getByRole('button', { name: 'Satellite', exact: true })).toHaveAttribute('aria-pressed', 'true');
});
