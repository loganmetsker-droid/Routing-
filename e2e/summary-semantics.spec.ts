import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`date and summary groups have supported names ${width}px ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('group', { name: 'Dispatch summary', exact: true })).toBeVisible();
    if (width >= 900) await expect(page.getByRole('group', { name: /^Current operating date:/ })).toBeVisible();
    await page.goto('/dispatch', { waitUntil: 'domcontentloaded' });
    // Only one copy of today's date: the global header on desktop, the dispatch bar on smaller screens.
    await expect(page.getByRole('group', { name: /^Current (operating|dispatch) date:/ })).toHaveCount(1);
    await expect(page.getByRole('group', { name: width >= 900 ? /^Current operating date:/ : /^Current dispatch date:/ })).toBeVisible();
    await page.goto('/tracking', { waitUntil: 'domcontentloaded' });
    const replay = page.getByRole('button', { name: /^(Play|Pause) replay$/ });
    await expect(replay).toHaveCount(1);
    await expect(replay.locator('..')).not.toHaveAttribute('aria-label');
  });
}
