import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test('offline streets report loss of geography without dropping route work', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.route(/https:\/\/[^/]*(?:arcgis\.com|arcgisonline\.com)\//, route => route.abort());
  await page.goto('/dispatch');
  const map = page.locator('.leaflet-container').first();
  await expect(map.locator('.fleet-basemap-notice')).toContainText(/unavailable|not configured/i);
  await expect(page.getByRole('button', { name: 'Daylight', exact:true })).toHaveAttribute('aria-pressed','true');
  await expect(page.getByTestId('dispatch-execution-summary')).toBeVisible();
});

test('unsupported graphics leave the dispatcher and style controls usable', async ({page}) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof original>) {
      if (String(args[0]).includes('webgl')) return null;
      return Reflect.apply(original, this, args);
    } as typeof original;
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/dispatch');
  const map = page.locator('.leaflet-container').first();
  await expect(map).toHaveAttribute('data-basemap-state', 'unavailable');
  await page.getByRole('button', { name: 'Dusk', exact: true }).press('Enter');
  await expect(map).toHaveAttribute('data-basemap-appearance', 'streets');
  await expect(map).toHaveAttribute('data-basemap-state', 'unavailable');
  await expect(page.getByTestId('dispatch-execution-summary')).toBeVisible();
  expect(errors).toEqual([]);
});

test('live local preview renders real geography and changes style without remounting route work', async ({ page }, info) => {
  test.skip(process.env.TROVAN_VERIFY_LIVE_TILES !== '1', 'Opt in on local loopback only; needs provider connectivity.');
  const base = new URL(String(info.project.use.baseURL));
  expect(['127.0.0.1','localhost']).toContain(base.hostname);
  await preparePreviewSession(page, { role: 'dispatcher' });
  const tilePaths = new Set<string>();
  page.on('response', r => {
    if (r.ok() && r.url().includes('basemaps.arcgis.com/')) tilePaths.add(new URL(r.url()).pathname);
  });
  await page.setViewportSize({width:1440,height:960});
  await page.goto('/dispatch');
  const map = page.locator('.leaflet-container').first();
  await map.scrollIntoViewIfNeeded();
  await expect(map).toHaveAttribute('data-basemap-state','ready',{timeout:45000});
  await expect(map.locator('canvas').first()).toBeVisible();
  expect([...tilePaths].some(url => url.includes('/tile/') && url.endsWith('.pbf'))).toBeTruthy();
  expect([...tilePaths].some(url => url.includes('/fonts/') && url.endsWith('.pbf'))).toBeTruthy();
  const markers = await map.locator('.leaflet-marker-icon').count();
  await map.screenshot({path:info.outputPath('daylight.png')});
  await page.getByRole('button',{name:'Dusk',exact:true}).press('Enter');
  await expect(map).toHaveAttribute('data-basemap-appearance','streets');
  await expect(map).toHaveAttribute('data-basemap-state','ready',{timeout:45000});
  expect(await map.locator('.leaflet-marker-icon').count()).toBe(markers);
  await page.getByRole('button',{name:'Aerial',exact:true}).click();
  await expect(map).toHaveAttribute('data-basemap-appearance','satellite');
  await expect(map).toHaveAttribute('data-basemap-state','ready',{timeout:45000});
  await expect(map.locator('.leaflet-control-attribution')).toContainText('Esri');
});
