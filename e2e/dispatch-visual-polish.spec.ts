import { test, expect } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test.beforeEach(async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
});

for (const width of [1536, 1280, 898, 390]) {
  test(`Dispatch visual hierarchy and safeguards at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/dispatch');
    const board = page.getByTestId('dispatch-board-page');
    const status = page.getByTestId('dispatch-live-status');
    await expect(status).toBeVisible();
    await expect(status).toContainText('Active drivers9 / 11');
    const action = page.getByRole('button', { name: 'Dispatch All (1)', exact: true });
    const statusBounds = await status.boundingBox();
    const actionBounds = await action.boundingBox();
    expect(statusBounds!.y + statusBounds!.height).toBeLessThanOrEqual(actionBounds!.y);
    await expect(action).toHaveCSS('background-color', 'rgb(169, 99, 50)');
    await expect(board).toHaveCSS('font-family', '"Instrument Sans", "Avenir Next", "Segoe UI", sans-serif');
    await expect(page.getByRole('button', { name: 'Clean', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(board.locator('.leaflet-tile-pane')).toHaveCSS('filter', 'grayscale(1) brightness(1.06) contrast(0.88)');
    await expect(board.locator('.leaflet-control-attribution')).toBeVisible();
    const cards = page.locator('[data-testid^="dispatch-route-card-"]');
    await expect(cards).toHaveCount(3);
    await expect(cards.first()).toHaveAttribute('data-execution-health', 'delayed');
    await expect(page.getByTestId('dispatch-route-card-route-alpha-001').getByRole('button', { name: 'Dispatch', exact: true })).toBeDisabled();
    await expect(page.getByTestId('dispatch-route-card-route-beta-002').getByRole('button', { name: 'Dispatch', exact: true })).toBeEnabled();
    const ranks = await cards.evaluateAll(elements => elements.map(el => Number(el.getAttribute('data-execution-priority'))));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    await page.getByRole('button', { name: 'Auto-refresh on', exact: true }).click();
    await expect(status).toContainText('Auto-refreshPaused');
    await page.getByRole('button', { name: 'Auto-refresh off', exact: true }).click();
    await expect(status).toContainText('Auto-refreshOn');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `.tmp/playwright/dispatch-polish-${width}.png`, fullPage: true });
    await page.getByRole('heading', { name: 'Routes by Execution Priority', exact: true }).evaluate(element => element.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: `.tmp/playwright/dispatch-priority-${width}.png` });
    await page.getByRole('heading', { name: 'Exceptions & communications', exact: true }).evaluate(element => element.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: `.tmp/playwright/dispatch-communications-${width}.png` });
    expect(errors).toEqual([]);
  });
}

test('execution filters, assignment and dispatch confirmation remain accessible', async ({ page }) => {
  await page.goto('/dispatch');
  const summary = page.getByTestId('dispatch-execution-summary');
  await summary.getByRole('button', { name: /Awaiting data/ }).click();
  await expect(page.locator('[data-testid^="dispatch-route-card-"]')).toHaveCount(2);
  await summary.getByRole('button', { name: /Delayed/ }).click();
  await expect(page.locator('[data-testid^="dispatch-route-card-"]')).toHaveCount(1);
  await summary.getByRole('button', { name: /^All/ }).click();
  const beta = page.getByTestId('dispatch-route-card-route-beta-002');
  const selection = beta.getByRole('button', { name: /^Select / });
  await selection.focus();
  await selection.press('Enter');
  await expect(selection).toHaveAttribute('aria-pressed', 'true');
  await expect(beta).not.toHaveAttribute('role', 'button');
  await expect(beta.getByRole('combobox', { name: /^Driver/ })).toBeVisible();
  await beta.getByRole('combobox', { name: /^Driver/ }).click();
  await expect(page.getByRole('option', { name: 'Anna Quinn', exact: true })).toHaveCSS('font-weight', '400');
  await page.getByRole('option', { name: 'Anna Quinn', exact: true }).click();
  await expect(beta.getByRole('textbox', { name: 'Dispatch note' })).toBeVisible();
  await beta.getByRole('textbox', { name: 'Dispatch note' }).fill('Gate');
  await beta.getByRole('textbox', { name: 'Dispatch note' }).press('Space');
  await expect(beta.getByRole('textbox', { name: 'Dispatch note' })).toHaveValue('Gate ');
  await page.getByRole('button', { name: 'Dispatch All (1)', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Clean default replaces legacy satellite; workspace map preferences stay shared', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('trovan.map.baseStyle', 'satellite'));
  for (const route of ['/dispatch', '/routing', '/dashboard', '/tracking']) {
    await page.goto(route);
    await expect(page.getByRole('button', { name: 'Clean', exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByRole('button', { name: 'Streets', exact: true }).click();
  await page.goto('/dispatch');
  await expect(page.getByRole('button', { name: 'Streets', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Clean', exact: true }).click();
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(page.getByTestId('dispatch-live-status')).toBeVisible();
  await expect(page.getByTestId('dispatch-live-status')).toHaveCSS('background-color', 'rgb(32, 34, 37)');
  await page.screenshot({ path: '.tmp/playwright/dispatch-polish-dark.png', fullPage: true });
});
