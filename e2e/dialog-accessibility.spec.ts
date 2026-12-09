import { expect, test } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { preparePreviewSession } from './helpers/preview-session';

const axePath = process.env.AXE_SCRIPT_PATH;
const surfaces = [
  { path: 'jobs', action: 'New Job', title: 'Create Job' },
  { path: 'customers', action: 'Add Customer', title: 'Add Customer' },
  { path: 'drivers', action: 'Add Driver', title: 'Add Driver' },
  { path: 'vehicles', action: 'Add Vehicle', title: 'Add Vehicle' },
  { path: 'exceptions', action: 'New exception', title: 'Create routing constraint' },
];

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  for (const surface of surfaces) {
    test(`${surface.path} editor accessibility ${width}px ${mode}`, async ({ page }) => {
      test.skip(!axePath, 'Set AXE_SCRIPT_PATH to the local axe-core script.');
      await preparePreviewSession(page, { role: 'dispatcher' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/${surface.path}`, { waitUntil: 'domcontentloaded' });
      const trigger = page.getByRole('button', { name: surface.action, exact: true });
      await trigger.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleName(surface.title);
      await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
      await page.evaluate(() => document.fonts.ready);
      await page.addScriptTag({ path: axePath! });
      const results = await page.evaluate(async () => {
        type Finding = { id: string; impact: string; nodes: { target: string[]; failureSummary?: string }[] };
        const axe = (window as unknown as { axe: {
          run: (node: Document, options: object) => Promise<{ violations: Finding[]; incomplete: Finding[] }>;
        } }).axe;
        return axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } });
      });
      const folder = '.tmp/playwright/dialog-accessibility';
      await mkdir(folder, { recursive: true });
      const name = `${surface.path}-${width}-${mode}`;
      await writeFile(`${folder}/${name}.json`, JSON.stringify(results, null, 2));
      await page.screenshot({ path: `${folder}/${name}.png` });
      expect(results.violations.filter(item => ['critical', 'serious'].includes(item.impact))).toEqual([]);
      const bounds = await dialog.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      await page.keyboard.press('Tab');
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
      // The background root is aria-hidden by MUI. Verify the modal's boundary,
      // not just its initial focus, before dispositioning that axe incomplete.
      const lastButton = dialog.locator('button:enabled').last();
      await lastButton.focus();
      await page.keyboard.press('Tab');
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Shift+Tab');
      await expect(lastButton).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });
  }
}
