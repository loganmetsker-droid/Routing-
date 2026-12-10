import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const [width, mode] of [[1536, 'light'], [898, 'dark'], [390, 'light']] as const) {
  test(`fleet desk artwork, Today and navigation at ${width}px in ${mode}`, async ({ page }, info) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript((selected) => localStorage.setItem('trovan.theme.mode', selected), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/dashboard');
    const overview = page.locator('.today-overview');
    await expect(overview.getByRole('heading', { name: 'Today' })).toBeVisible();
    if (mode === 'light') await expect(overview).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(overview.getByRole('button', { name: 'Open dispatch' })).toBeVisible();
    if (width < 900) await page.getByRole('button', { name: 'Open navigation' }).click();
    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    const lettering = nav.getByRole('img', { name: 'Trovan Dispatch' });
    await expect(lettering).toBeVisible();
    await expect.poll(() => lettering.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(778);
    await expect(nav.getByRole('link', { name: 'Today', exact: true })).toHaveAttribute('aria-current', 'page');
    await page.screenshot({ path: info.outputPath('shell.png'), animations: 'disabled' });
    const jobs = nav.getByRole('link', { name: 'Jobs', exact: true });
    await jobs.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();
    await expect(page.locator('.jobs-status-board')).toBeVisible();
    if (mode === 'dark') {
      const selected = page.getByRole('button', { name: 'Board', exact: true });
      await expect(selected).toHaveCSS('background-color', 'rgb(33, 64, 63)');
      await expect(selected).toHaveCSS('color', 'rgb(180, 236, 221)');
    }
    if (width < 900) {
      await expect(page.getByRole('dialog', { name: 'Navigation' })).toHaveCount(0);
      await expect(page.locator('.MuiDrawer-modal:visible')).toHaveCount(0);
    }
    await page.screenshot({ path: info.outputPath('jobs.png'), animations: 'disabled' });
  });
}

for (const mode of ['light', 'dark']) {
  test(`driver can reach the handheld route and help in ${mode} mode`, async ({ page }, info) => {
    await preparePreviewSession(page, { role: 'driver' });
    await page.addInitScript((selected) => localStorage.setItem('trovan.theme.mode', selected), mode);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/driver');
    await expect(page.getByRole('heading', { name: 'Anna Quinn' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('driver-manifest.png'), animations: 'disabled' });
    await page.getByRole('link', { name: /Driver Quick Start & Help/ }).click();
    await expect(page.getByTestId('driver-help-page')).toHaveCSS('background-color', mode === 'dark' ? 'rgb(17, 29, 34)' : 'rgb(243, 246, 246)');
    await page.goBack();
    await page.getByRole('link', { name: /start stop flow/i }).first().click();
    await expect(page.getByRole('heading', { name: /Stop 1 of 1/ })).toBeVisible();
    await page.getByRole('button', { name: 'Open stop details' }).click();
    await expect(page.getByRole('button', { name: /Close stop details/i })).toBeVisible();
    await page.screenshot({ path: info.outputPath('driver-dialog.png'), animations: 'disabled' });
  });
}
