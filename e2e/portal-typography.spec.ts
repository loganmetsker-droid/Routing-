import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

// Inspect rendered glyphs: a CSS family string alone can pass with a fallback font.
async function expectRenderedSystemUI(page: Page, selector: string) {
  await expect(page.locator(selector).first()).toBeVisible();
  await expect(page.locator(selector).first()).toHaveCSS('font-family', /system-ui/);
  await page.evaluate(() => document.fonts.ready);
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('DOM.enable');
    await session.send('CSS.enable');
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
    expect(fonts.some(font => !font.isCustomFont && font.glyphCount > 0), JSON.stringify(fonts)).toBe(true);
  } finally {
    await session.detach();
  }
}

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`portal renders its real font at ${width}px ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    for (const route of ['dashboard', 'routing', 'jobs']) {
      await page.goto(`/${route}`, { waitUntil: 'domcontentloaded' });
      const heading = route === 'dashboard' ? '.today-heading h1' : 'main h1';
      await expectRenderedSystemUI(page, heading);
      if (route !== 'jobs') {
        await expectRenderedSystemUI(page, '[data-testid="map-style-toggle"] button');
      }
      if (route === 'dashboard' && mode === 'light') {
        await expect(page.locator('.today-overview')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      }
      await page.locator(heading).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `.tmp/playwright/portal-type-${route}-${width}-${mode}.png` });
    }
    const trigger = page.getByRole('button', { name: 'New Job', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Create Job', exact: true });
    await expect(dialog).toBeVisible();
    await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
    await expectRenderedSystemUI(page, '[role="dialog"] h2');
    await page.screenshot({ path: `.tmp/playwright/portal-type-job-dialog-${width}-${mode}.png` });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}
