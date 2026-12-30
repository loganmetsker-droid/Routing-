import { test, expect, type Page } from '@playwright/test';
import axe from 'axe-core';
import { preparePreviewSession } from './helpers/preview-session';

async function checkMapTargets(page: Page) {
  await page.addScriptTag({ content: axe.source });
  const blocked = await page.evaluate(async () => {
    const audit = (window as unknown as { axe: typeof axe }).axe;
    const result = await audit.run(document, { runOnly: { type: 'rule', values: ['target-size'] } });
    return result.violations.flatMap(rule => rule.nodes.map(node => [node.target, node.failureSummary]));
  });
  expect(blocked).toEqual([]);
}

for (const width of [390, 898, 1536]) {
  test(`planned stops have usable targets beside reported vehicles at ${width}px`, async ({ page }, testInfo) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/dispatch', { waitUntil: 'domcontentloaded' });
    const stops = page.locator('main .custom-stop-marker');
    await expect.poll(() => page.locator('main .custom-stop-marker, main .custom-nearby-stop-marker')
      .evaluateAll(nodes => nodes.reduce((count, node) => count + (node.classList.contains('custom-nearby-stop-marker')
        ? Number(node.textContent) : 1), 0))).toBe(4);
    await expect(page.locator('main .custom-vehicle-marker').first()).toBeVisible();
    await expect.poll(() => stops.evaluateAll(nodes => {
      const fleet = document.querySelectorAll('main .custom-vehicle-marker, main .custom-stop-marker');
      return nodes.filter(stop => {
        const a = stop.getBoundingClientRect();
        return a.width < 24 || a.height < 24 || [...fleet].some(other => {
          if (other === stop) return false;
          const b = other.getBoundingClientRect();
          return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        });
      }).map(stop => stop.getAttribute('title'));
    }), { timeout: 3500 }).toEqual([]);
    const stop = page.getByRole('button', { name: 'DEN-220 stop 1', exact: true });
    await expect(stop).toBeVisible();
    await page.locator('main .trovan-map').first().screenshot({path: testInfo.outputPath('dispatch.png')});
    await checkMapTargets(page);
    await stop.click();
    await expect(page.locator('.leaflet-popup-content')).toContainText('Stop #1');
    // Exercise the warning layout deterministically, rather than racing the loading label.
    await page.route(/https:\/\/[^/]*(?:arcgis\.com|arcgisonline\.com)\//, route => route.abort());
    await page.goto('/routing', { waitUntil: 'domcontentloaded' });
    const unassigned = page.locator('main .custom-unassigned-job-marker');
    await expect(unassigned.first()).toBeAttached();
    expect(await unassigned.evaluateAll(nodes => nodes.every(node =>
      node.clientWidth >= 24 && node.clientHeight >= 24))).toBe(true);
    await page.locator('main .trovan-map').first().screenshot({path: testInfo.outputPath('routing.png')});
    const notice = page.locator('main .fleet-basemap-notice').first();
    await expect(notice).toContainText(/unavailable|not configured/i);
    const credit = page.locator('main .leaflet-control-attribution').first();
    await expect(credit).toBeVisible();
    const warning = await notice.boundingBox();
    const credits = await credit.boundingBox();
    expect(warning!.y + warning!.height).toBeLessThanOrEqual(credits!.y);
    await checkMapTargets(page);
    const zoom = page.getByRole('button', { name: 'Zoom in', exact: true });
    const first = unassigned.first();
    const position = await first.evaluate(node => (node as HTMLElement).style.transform);
    await zoom.press('Enter');
    await expect.poll(() => first.evaluate(node => (node as HTMLElement).style.transform)).not.toBe(position);
  });
}

for (const input of ['pointer', 'keyboard']) {
  test(`nearby Dispatch stops remain independently reachable from their shared map marker using ${input}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.setViewportSize({ width: 1536, height: 900 });
    await page.goto('/dispatch', { waitUntil: 'domcontentloaded' });
    // The taller fleet map can fit the two stops separately at its initial zoom.
    // Use Leaflet's overview zoom gesture to actually exercise the shared marker.
    await expect(page.getByRole('combobox', { name: /^Find a map stop/ })).toBeVisible();
    await page.getByRole('button', { name: 'Zoom out', exact: true }).click({ modifiers: ['Shift'] });
    const group = page.getByRole('button', { name: '2 nearby stops on DEN-112' });
    await expect(group).toBeVisible();
    if (input === 'keyboard') await group.press('Enter');
    else await group.click();
    const popup = page.locator('.leaflet-popup-content');
    await expect(popup).toContainText('Nearby stops');
    const stopNumber = input === 'keyboard' ? 2 : 1;
    const address = input === 'keyboard' ? '2100 Santa Fe' : '1425 Market Ave';
    await expect(popup.getByRole('button', { name: /^Stop #[12] ·/ })).toHaveCount(2);
    const stop = popup.getByRole('button', { name: new RegExp(`^Stop #${stopNumber} ·`) });
    if (input === 'keyboard') {
      await stop.focus();
      await expect(stop).toBeFocused();
      await page.keyboard.press('Enter');
    } else {
      await stop.click();
    }
    await expect(page.getByRole('combobox', { name: /^Find a map stop/ })).toContainText(`DEN-112 stop ${stopNumber}`);
    await expect(popup).toHaveCount(1);
    await expect(popup.getByText(`Stop #${stopNumber}`, { exact: true })).toBeVisible();
    await expect(popup).toContainText(address);
    await page.getByRole('button', { name: 'Close popup' }).click();
    await expect(popup).toHaveCount(0);
  });
}

for (const mode of ['light', 'dark']) {
  for (const width of [1536, 898, 390]) {
    test(`every Dispatch map stop is independently selectable at ${width}px in ${mode}`, async ({ page }) => {
      await preparePreviewSession(page, { role: 'dispatcher' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/dispatch', { waitUntil: 'domcontentloaded' });
      const selector = page.getByRole('combobox', { name: /^Find a map stop/ });
      await expect(selector).toBeVisible();
      await selector.click();
      const options = await page.getByRole('option').evaluateAll(nodes => nodes.slice(1).map(node => ({
        value: node.getAttribute('data-value') || '', label: node.textContent || '',
      })));
      await page.keyboard.press('Escape');
      expect(options).toHaveLength(4);
      for (const option of options) {
        await selector.click();
        await page.getByRole('option', { name: option.label, exact: true }).click();
        const [routeId, index] = JSON.parse(option.value) as [string, number];
        const popup = page.locator('.leaflet-popup-content');
        await expect(popup).toHaveCount(1);
        await expect(popup).toContainText(`Stop #${index + 1}`);
        await expect(popup).toContainText(option.label.split(' — ')[1]);
        await expect(page.getByRole('status').filter({ hasText: option.label })).toBeVisible();
        await expect(page.locator(`[data-route-id="${routeId}"]`)).toHaveAttribute('data-route-focus', 'selected');
      }
      await selector.click();
      await page.getByRole('option', { name: 'Select a stop to view on the map', exact: true }).click();
      await expect(page.locator('.leaflet-popup-content')).toHaveCount(0);
      await selector.focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('listbox').locator('..')).toHaveCSS('opacity', '1');
      await page.screenshot({ path: `.tmp/playwright/u10-map-menu-${width}-${mode}.png`, timeout: 10000 });
      await page.keyboard.press('Enter');
      await expect(selector).toContainText(options[0].label);
      await expect(page.locator('.leaflet-popup-content')).toContainText(options[0].label.split(' — ')[1]);
      await expect(page.locator('.leaflet-popup')).toHaveCSS('opacity', '1');
      await expect(selector).toBeFocused();
      await page.screenshot({ path: `.tmp/playwright/u10-map-stop-${width}-${mode}.png`, timeout: 10000 });
      await page.keyboard.press('Tab');
      await expect(selector).not.toBeFocused();
    });
  }
}
