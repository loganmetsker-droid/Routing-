import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test.beforeEach(async ({ page }) => preparePreviewSession(page, { role: 'dispatcher' }));
for (const width of [1536, 898, 390]) {
  test(`status board works at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/jobs');
    const board = page.getByTestId('jobs-status-board');
    await expect(board).toBeVisible();
    if (width <= 699) {
      await expect(page.getByRole('tablist', { name: 'Job status lanes' })).toBeVisible();
      await expect(board.getByRole('tabpanel')).toHaveCount(1);
    } else {
      await expect(board.getByRole('region')).toHaveCount(3);
    }
    await expect(page.getByTestId('jobs-table-panel')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `.tmp/playwright/jobs-board-${width}.png` });
    await board.getByRole('button', { name: /^View job/ }).first().click();
    await expect(page.getByRole('dialog', { name: 'Job details' })).toBeVisible();
    await page.getByRole('button', { name: 'Close details' }).click();
    await board.getByRole('checkbox').first().check();
    await expect(page.getByTestId('jobs-bulk-bar')).toBeVisible();
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await page.getByRole('textbox', { name: 'Search jobs', exact: true }).fill('no-match-xyz');
    await expect(board.getByRole('button', { name: /^View job/ })).toHaveCount(0);
    await expect(board.getByText(/No jobs in this lane/)).toHaveCount(3);
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await page.getByRole('button', { name: 'List', exact: true }).click();
    await expect(page.getByTestId('jobs-table-panel')).toBeVisible();
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    await expect(board).toBeVisible();
  });
}
