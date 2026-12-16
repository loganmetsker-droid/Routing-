import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const luminance = (rgb: number[]) => rgb.slice(0, 3).reduce((sum, value, index) => {
  const channel = value / 255;
  const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  return sum + linear * [0.2126, 0.7152, 0.0722][index];
}, 0);

const components = (css: string) => (css.match(/[\d.]+/g) || []).map(Number);

test('refreshing attribution retains the focused credit but does not take focus back', async ({ page }) => {
  await preparePreviewSession(page, { role: 'owner' });
  await page.addInitScript(() => localStorage.setItem('trovan.theme.mode', 'dark'));
  await page.setViewportSize({ width: 1536, height: 900 });
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  const credit = page.locator('main .leaflet-control-attribution').first();
  const link = credit.getByRole('link', { name: 'Leaflet' });
  // Leaflet rebuilds the credit's children when the asynchronous basemap adds attribution.
  const refresh = () => credit.evaluate(el => el.replaceChildren(...Array.from(el.childNodes, node => node.cloneNode(true))));
  await link.focus();
  await expect(link).toBeFocused();
  await refresh();
  await expect(link).toBeFocused();
  await expect(link).toHaveCSS('outline-style', 'solid');
  const zoom = page.locator('main .leaflet-control-zoom-in').first();
  await zoom.focus();
  await refresh();
  await expect(zoom).toBeFocused();
});

for (const width of [390, 1536]) for (const mode of ['light', 'dark']) {
  test('map attribution stays readable above tiles at ' + width + 'px in ' + mode, async ({ page }) => {
    await preparePreviewSession(page, { role: 'owner' });
    await page.addInitScript(theme => localStorage.setItem('trovan.theme.mode', theme), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/MapServer/tile/**', route => route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="black"/></svg>',
    }));
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', mode);
    const credit = page.locator('main .leaflet-control-attribution').first();
    const link = credit.getByRole('link', { name: 'Leaflet' });
    await expect(link).toBeVisible();
    const palette = await credit.evaluate(el => {
      const anchor = el.querySelector('a[href*="leafletjs"]')!;
      return {
        label: getComputedStyle(el).color,
        background: getComputedStyle(el).backgroundColor,
        link: getComputedStyle(anchor).color,
        decoration: getComputedStyle(anchor).textDecorationLine,
      };
    });
    const bg = components(palette.background);
    expect(bg.length === 3 || bg[3] === 1, 'map credits must not depend on the tile color').toBe(true);
    for (const foreground of [palette.label, palette.link]) {
      const L = [luminance(components(foreground)), luminance(bg)].sort((a, b) => a - b);
      expect((L[1] + 0.05) / (L[0] + 0.05), 'small credit text needs 4.5:1 contrast').toBeGreaterThanOrEqual(4.5);
    }
    expect(palette.decoration).toContain('underline');
    await link.focus();
    await expect(link).toBeFocused();
    await expect(link).toHaveCSS('outline-style', 'solid');
  });
}
