import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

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
