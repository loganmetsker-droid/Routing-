import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const mode of ['light', 'dark']) {
  for (const width of [1536, 898, 390]) {
    test(`driver roster and edit recover at ${width}px ${mode}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-drivers-test' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
      await page.route('**/api/vehicles', route => route.fulfill({ json: { vehicles: [] } }));
      let loadFailed = true;
      let rejectSave = true;
      let patches = 0;
      let releaseSave: (() => void) | undefined;
      let driver = { id: 'driver-recovery-1', firstName: 'Test', lastName: 'Driver', email: 'driver@example.test', phone: '5551234567', licenseNumber: 'TEST-123', status: 'ACTIVE', assignedVehicleId: '', certifications: ['hazmat'] };
      await page.route('**/api/drivers', route => route.fulfill({ status: loadFailed ? 503 : 200, json: loadFailed ? { message: 'Unavailable' } : { drivers: [driver] } }));
      await page.route('**/api/drivers/driver-recovery-1', async route => {
        expect(route.request().method()).toBe('PATCH');
        patches++;
        if (rejectSave) return route.fulfill({ status: 400, json: { message: 'Driver update rejected' } });
        await new Promise<void>(resolve => { releaseSave = resolve; });
        driver = { ...driver, ...route.request().postDataJSON(), id: 'driver-recovery-1' };
        return route.fulfill({ json: { driver } });
      });
      await page.goto('/drivers?dataMode=live', { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('alert')).toContainText('Unable to load the driver roster');
      await expect(page.getByTestId('drivers-page')).toHaveCount(0);
      loadFailed = false;
      await page.getByRole('button', { name: 'Retry', exact: true }).focus();
      await page.keyboard.press('Enter');
      const row = page.getByRole('row').filter({ hasText: 'driver-recovery-1' });
      await row.getByRole('button', { name: 'Edit', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Edit Driver', exact: true });
      await dialog.getByLabel('First name', { exact: true }).fill('Updated');
      await dialog.getByRole('button', { name: 'Save Driver', exact: true }).click();
      await expect(dialog.getByRole('alert')).toContainText('Driver update rejected');
      await expect(dialog.getByRole('alert')).toBeFocused();
      await expect(dialog.getByLabel('First name', { exact: true })).toHaveValue('Updated');
      await expect(dialog.getByLabel('Certifications', { exact: true })).toHaveValue('hazmat');
      await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
      await page.screenshot({ path: `.tmp/playwright/u5-driver-error-${width}-${mode}.png`, timeout: 10000 });
      rejectSave = false;
      await dialog.getByRole('button', { name: 'Save Driver', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(dialog.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled();
      await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
      await expect.poll(() => Boolean(releaseSave)).toBe(true);
      loadFailed = true;
      releaseSave!();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole('alert').filter({ hasText: 'Roster refresh failed' })).toBeVisible();
      await expect(row).toContainText('Test Driver');
      loadFailed = false;
      await page.getByRole('button', { name: 'Retry roster', exact: true }).click();
      await expect(row).toContainText('Updated Driver');
      expect(patches).toBe(2);
      expect(driver.id).toBe('driver-recovery-1');
      expect(driver.certifications).toEqual(['hazmat']);
      await page.screenshot({ path: `.tmp/playwright/u5-driver-success-${width}-${mode}.png`, timeout: 10000 });
    });
  }
}

test('vehicle driver choices disclose roster failure and recover by keyboard', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-driver-options-test' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
  await page.route('**/api/vehicles', route => route.fulfill({ json: { vehicles: [] } }));
  let fail = true;
  await page.route('**/api/drivers', route => route.fulfill({ status: fail ? 503 : 200, json: fail ? { message: 'Unavailable' } : { drivers: [{ id: 'driver-1', firstName: 'Test', lastName: 'Driver' }] } }));
  await page.goto('/vehicles?dataMode=live', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('alert').filter({ hasText: 'Driver roster unavailable' })).toBeVisible();
  await page.getByRole('button', { name: 'Add Vehicle', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Vehicle', exact: true });
  await dialog.getByText('Advanced routing constraints', { exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: /Only allow these drivers/ })).toHaveAttribute('aria-disabled', 'true');
  fail = false;
  await dialog.getByRole('button', { name: 'Retry drivers', exact: true }).focus();
  await page.keyboard.press('Enter');
  const choices = dialog.getByRole('combobox', { name: /Only allow these drivers/ });
  await expect(choices).not.toHaveAttribute('aria-disabled', 'true');
  await choices.click();
  await expect(page.getByRole('option', { name: 'Test Driver', exact: true })).toBeVisible();
});

test('an empty driver roster is distinct from denied access', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-empty-drivers-test' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } } }));
  await page.route('**/api/vehicles', route => route.fulfill({ json: { vehicles: [] } }));
  let denied = true;
  await page.route('**/api/drivers', route => route.fulfill({ status: denied ? 403 : 200, json: denied ? { message: 'Forbidden' } : { drivers: [] } }));
  await page.goto('/drivers?dataMode=live', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('alert')).toContainText('Unable to load the driver roster');
  await expect(page.getByTestId('drivers-page')).toHaveCount(0);
  denied = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('Showing 0 to 0 of 0 drivers', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Unable to load the driver roster' })).toHaveCount(0);
});
