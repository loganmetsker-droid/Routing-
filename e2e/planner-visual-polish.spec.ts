import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test.beforeEach(async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
});

for (const width of [898, 390, 1536]) {
  test(`planner map and visual controls at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: width === 898 ? 778 : 1000 });
    await page.goto('/routing');
    const planner = page.getByTestId('routing-workspace-page');
    await expect(planner).toBeVisible();
    const map = page.getByTestId('routing-map-panel');
    await expect(map).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clean', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('routing-map-geometry-note')).toContainText('Dashed lines connect stops');
    const selectedLine = map.locator('path.trovan-route-line.is-selected');
    await expect(selectedLine).toHaveCount(1);
    await expect(selectedLine).toHaveAttribute('d', /M.*L/);
    await expect(selectedLine).toHaveCSS('filter', 'none');
    await expect(map.locator('.leaflet-overlay-pane')).toHaveCSS('filter', 'none');
    await expect(map.locator('.leaflet-control-attribution')).toBeVisible();

    const mode = page.getByRole('combobox', { name: 'Map display mode' });
    for (const value of ['all', 'density', 'exceptions', 'selected']) {
      await mode.selectOption(value);
      await expect(mode).toHaveValue(value);
    }
    await expect(selectedLine).toHaveCount(1);
    await page.getByRole('button', { name: 'Satellite', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Satellite', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Clean', exact: true }).click();
    await page.getByTestId('routing-map-draw-area').click();
    await expect(page.getByTestId('routing-map-draw-area')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('routing-map-draw-area').click();

    const stop = page.getByRole('button', { name: 'Select RT-1 stop 2', exact: true });
    await stop.click();
    await expect(stop).toHaveAttribute('aria-pressed', 'true');
    const bounds = await stop.boundingBox();
    expect(bounds?.width).toBe(34);
    expect(bounds?.height).toBe(34);
    await expect(stop).toHaveCSS('border-radius', '6px');
    await expect(page.getByTestId('optimizer-provenance').getByRole('heading')).toHaveCSS('text-transform', 'none');
    await expect(page.getByTestId('optimizer-provenance').getByRole('heading')).toHaveCSS('font-family', /Instrument Sans/);
    await expect(page.getByTestId('routing-planning-kpis')).toContainText('Planned coverage');
    await expect(page.getByTestId('routing-planning-kpis')).toContainText('4 of 54 jobs routed');
    await expect(page.getByTestId('routing-planning-kpis')).not.toContainText('SLA');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await map.scrollIntoViewIfNeeded();
    await map.screenshot({ path: `.tmp/playwright/planner-map-${width}.png` });
    await page.getByTestId('optimizer-provenance').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `.tmp/playwright/planner-summary-${width}.png` });
    await page.getByTestId('routing-route-timeline-strip').screenshot({ path: `.tmp/playwright/planner-timeline-${width}.png` });
    expect(errors).toEqual([]);
  });
}
