import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) for (const mode of ['light', 'dark']) {
  test(`customer edit recovery ${width} ${mode}`, async ({ page }) => {
    await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-customer-save' });
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
    await page.route('**/api/jobs', route => route.fulfill({ json: { jobs: [] } }));
    let customer = { id: 'customer-save', name: 'Recovery customer', notes: 'Existing notes', exceptions: 'Use receiving entrance' };
    await page.route('**/api/customers', route => route.fulfill({ json: { customers: [customer] } }));
    let reject = true;
    let patches = 0;
    let release: (() => void) | undefined;
    await page.route('**/api/customers/customer-save', async route => {
      expect(route.request().method()).toBe('PATCH');
      patches++;
      if (reject) return route.fulfill({ status: 400, json: { message: 'Customer update rejected' } });
      await new Promise<void>(resolve => { release = resolve; });
      customer = { ...customer, ...route.request().postDataJSON(), id: 'customer-save' };
      return route.fulfill({ json: { customer } });
    });
    await page.goto('/customers?dataMode=live', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Edit Recovery customer', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Edit Customer', exact: true });
    await editor.getByLabel('Notes', { exact: true }).fill('Retained customer draft');
    await editor.getByRole('button', { name: 'Save Customer', exact: true }).click();
    await expect(editor.getByRole('alert')).toContainText('Customer update rejected');
    await expect(editor.getByRole('alert')).toBeFocused();
    await expect(editor.getByLabel('Notes', { exact: true })).toHaveValue('Retained customer draft');
    await expect(editor.getByLabel('Additional constraints', { exact: true })).toHaveValue('Use receiving entrance');
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: `.tmp/playwright/u4-customer-save-error-${width}-${mode}.png` });
    reject = false;
    await editor.getByRole('button', { name: 'Save Customer', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(editor.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled();
    await expect(editor.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(editor).toBeVisible();
    await page.keyboard.press('Enter');
    expect(patches).toBe(2);
    await expect.poll(() => Boolean(release)).toBe(true);
    release!();
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole('alert')).toContainText('Customer updated.');
    await page.getByRole('row', { name: 'Select customer Recovery customer' }).click();
    await expect(page.getByText('Retained customer draft', { exact: true })).toBeVisible();
    expect(customer.id).toBe('customer-save');
    expect(customer.exceptions).toBe('Use receiving entrance');
    expect(patches).toBe(2);
  });
}
