import { test, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { preparePreviewSession } from './helpers/preview-session';

const axePath = process.env.AXE_SCRIPT_PATH;
const pages = ['dashboard', 'routing', 'dispatch', 'jobs', 'customers', 'drivers', 'vehicles', 'analytics', 'tracking', 'pod', 'exceptions', 'settings', 'academy'];

test('capture current portal accessibility findings', async ({ page }) => {
  test.skip(!axePath, 'Set AXE_SCRIPT_PATH to a local axe-core script to run the audit.');
  test.setTimeout(180_000);
  await preparePreviewSession(page, { role: 'owner' });
  const findings: unknown[] = [];
  const output = '.tmp/playwright/current-accessibility';
  await mkdir(output, { recursive: true });
  const mode = process.env.AUDIT_COLOR_MODE === 'dark' ? 'dark' : 'light';
  await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
  for (const width of [1536, 898, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of pages) {
      await page.goto(`/${path}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('main')).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await page.addScriptTag({ path: axePath! });
      const result = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (node: Document, options: object) => Promise<unknown> } }).axe;
        return axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } });
      });
      findings.push({ path, width, mode, result });
      await writeFile(`${output}/findings-${mode}.json`, JSON.stringify(findings, null, 2));
      await page.screenshot({ path: `${output}/${path}-${width}-${mode}.png`, timeout: 10000 });
      console.log(`Audited ${path} at ${width}px`);
    }
  }
});
