import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const mode of ['light', 'dark']) {
  test(`Jobs phone board shows one keyboard-selectable lane and preserves its queue ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto('/jobs', { waitUntil: 'domcontentloaded' });

    const board = page.getByTestId('jobs-status-board');
    const tabList = page.getByRole('tablist', { name: 'Job status lanes' });
    await expect(tabList).toBeVisible();
    await expect(tabList.getByRole('tab')).toHaveCount(3);
    await expect(tabList.getByRole('tab', { name: /Needs details/ })).toHaveAttribute('aria-selected', 'true');
    await expect(board.getByRole('tabpanel')).toHaveCount(1);
    await expect(board.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'jobs-lane-tab-needs');

    const needsScroller = board.locator('.jobs-lane-needs .jobs-lane-cards');
    await needsScroller.evaluate((element) => { element.scrollTop = 40; });

    await tabList.getByRole('tab', { name: /Needs details/ }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabList.getByRole('tab', { name: /Ready to plan/ })).toBeFocused();
    await expect(tabList.getByRole('tab', { name: /Ready to plan/ })).toHaveAttribute('aria-selected', 'true');
    await expect(board.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'jobs-lane-tab-ready');
    await page.keyboard.press('End');
    await expect(tabList.getByRole('tab', { name: /Assigned/ })).toBeFocused();
    await expect(board.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'jobs-lane-tab-assigned');
    await page.keyboard.press('Home');
    await expect(tabList.getByRole('tab', { name: /Needs details/ })).toBeFocused();
    await expect(await needsScroller.evaluate((element) => element.scrollTop)).toBe(40);

    const search = page.getByRole('textbox', { name: 'Search jobs', exact: true });
    await search.fill('Riverfront');
    await expect(search).toHaveValue('Riverfront');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await expect(search).toHaveValue('Riverfront');

    const jobOpen = board.getByRole('button', { name: /View job/i });
    await expect(jobOpen).toHaveCount(1);
    await jobOpen.click();
    await expect(page.getByRole('dialog', { name: 'Job details' })).toBeVisible();
    await expect(page.getByTestId('jobs-inspector')).toContainText('Riverfront Catering');
    await page.getByRole('button', { name: 'Close details' }).click();
    await expect(jobOpen).toBeFocused();
    await expect(board.getByRole('tabpanel')).toBeVisible();
    await jobOpen.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Job details' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Job details' })).toBeHidden();
    await expect(jobOpen).toBeFocused();
    await expect(search).toHaveValue('Riverfront');

    await page.screenshot({ path: `.tmp/playwright/jobs-mobile-lanes-${mode}.png`, fullPage: true, animations: 'disabled' });
  });
}
