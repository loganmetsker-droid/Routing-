import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const mode of ['light', 'dark']) for (const width of [1536, 898, 390]) {
  test(`customer selection follows URL history ${width} ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-customer-navigation' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
    await page.route('**/api/jobs', route => route.fulfill({ json: { jobs: [] } }));
    const writes: string[] = [];
    await page.route('**/api/customers', route => {
      if (route.request().method() !== 'GET') writes.push(route.request().method());
      return route.fulfill({ json: { customers: [
        { id: 'customer-alpha', name: 'Alpha customer', notes: 'Alpha customer detail' },
        { id: 'customer-beta', name: 'Beta customer', notes: 'Beta customer detail' },
      ] } });
    });
    await page.goto('/customers?dataMode=live&customerId=customer-alpha#directory', { waitUntil: 'domcontentloaded' });
    const alpha = page.getByRole('row', { name: 'Select customer Alpha customer', includeHidden: true });
    const beta = page.getByRole('row', { name: 'Select customer Beta customer', includeHidden: true });
    await expect(alpha).toHaveClass(/Mui-selected/);
    await expect(page.getByText('Alpha customer detail', { exact: true })).toBeVisible();
    if (width < 900) await page.getByRole('button', { name: 'Back to customers' }).click();
    await page.getByPlaceholder('Search customers...').fill('customer');
    await beta.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/customerId=customer-beta#directory$/);
    await expect(page).toHaveURL(/dataMode=live/);
    await expect(beta).toHaveClass(/Mui-selected/);
    await expect(page.getByText('Beta customer detail', { exact: true })).toBeVisible();
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await expect(alpha).toHaveClass(/Mui-selected/);
    await expect(page.getByText('Alpha customer detail', { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder('Search customers...')).toHaveValue('customer');
    await page.goForward({ waitUntil: 'domcontentloaded' });
    await expect(beta).toHaveClass(/Mui-selected/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(beta).toHaveClass(/Mui-selected/);
    if (width < 900) await page.getByRole('button', { name: 'Back to customers' }).click();
    await alpha.click();
    await expect(page).toHaveURL(/customerId=customer-alpha#directory$/);
    await expect(alpha).toHaveClass(/Mui-selected/);
    await page.getByText('Alpha customer detail', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `.tmp/playwright/u4-customer-selection-${width}-${mode}.png` });
    expect(writes).toEqual([]);
  });
}
