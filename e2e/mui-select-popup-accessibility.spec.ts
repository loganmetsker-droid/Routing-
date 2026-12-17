import { expect, test, type Locator, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

// Routing deliberately uses a native select for its map-display control. These
// pages use MUI's lazily-mounted listbox implementation, which is the source
// of the initial axe manual-review entries.
const pages = ['dispatch', 'vehicles', 'pod', 'academy'];

async function assertExpandedPopup(page: Page, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  await control.focus();
  await page.keyboard.press('Enter');
  await expect(control).toHaveAttribute('aria-expanded', 'true');
  const popupId = await control.getAttribute('aria-controls');
  expect(popupId).toBeTruthy();
  const popup = page.locator(`[id="${popupId}"]`);
  await expect(popup).toHaveAttribute('role', 'listbox');
  await expect(popup.getByRole('option')).not.toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(control).toHaveAttribute('aria-expanded', 'false');
  await expect(control).toBeFocused();
}

for (const width of [1536, 390]) for (const mode of ['light', 'dark']) {
  test(`open MUI filter menus reference mounted listboxes ${width}px ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'owner' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    for (const path of pages) {
      await page.goto(`/${path}`, { waitUntil: 'domcontentloaded' });
      const control = page.locator('[role="combobox"][aria-controls]:not([aria-disabled="true"])').first();
      await expect(control, `${path} should have an enabled MUI select to inspect`).toBeVisible();
      await assertExpandedPopup(page, control);
      await page.screenshot({ path: `.tmp/playwright/u10-select-popup-${path}-${width}-${mode}.png`, fullPage: true });
    }
  });
}
