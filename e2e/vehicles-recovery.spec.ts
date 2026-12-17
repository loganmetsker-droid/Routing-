import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const mode of ['light', 'dark']) {
  for (const width of [1536, 898, 390]) {
    test(`vehicle load, create and same-record edit recovery at ${width}px ${mode}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-vehicles-test' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
        id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org',
      } } }));
      await page.route('**/api/drivers', route => route.fulfill({ json: { drivers: [] } }));
      let loadFailed = true;
      let rejectSave = true;
      let creates = 0;
      let patches = 0;
      let releaseCreate: (() => void) | undefined;
      const vehicles: Array<Record<string, unknown>> = [{ id: 'existing-vehicle', make: 'Existing', model: 'Fleet', licensePlate: 'EXISTING', status: 'AVAILABLE', vehicleType: 'cargo_van' }];
      await page.route('**/api/vehicles', async route => {
        if (route.request().method() === 'POST') {
          creates++;
          if (rejectSave) return route.fulfill({ status: 400, json: { message: 'License plate could not be accepted' } });
          await new Promise<void>(resolve => { releaseCreate = resolve; });
          const vehicle = { ...route.request().postDataJSON(), id: 'vehicle-recovery-1' };
          vehicles.push(vehicle);
          return route.fulfill({ json: { vehicle } });
        }
        return route.fulfill({ status: loadFailed ? 503 : 200, json: loadFailed ? { message: 'Unavailable' } : { vehicles } });
      });
      await page.route('**/api/vehicles/vehicle-recovery-1', async route => {
        expect(route.request().method()).toBe('PATCH');
        patches++;
        if (rejectSave) return route.fulfill({ status: 400, json: { message: 'Vehicle update rejected' } });
        vehicles[1] = { ...vehicles[1], ...route.request().postDataJSON(), id: 'vehicle-recovery-1' };
        return route.fulfill({ json: { vehicle: vehicles[1] } });
      });
      await page.goto('/vehicles?dataMode=live', { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Vehicles unavailable' })).toBeVisible();
      await expect(page.getByRole('table')).toHaveCount(0);
      loadFailed = false;
      await page.getByRole('button', { name: 'Retry vehicles' }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Add Vehicle', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Add Vehicle', exact: true });
      await dialog.getByLabel('Make', { exact: true }).fill('Recovery');
      await dialog.getByLabel('Model', { exact: true }).fill('Van');
      await dialog.getByLabel('License plate', { exact: true }).fill('TEST-RECOVERY');
      await dialog.getByRole('button', { name: 'Save Vehicle', exact: true }).click();
      await expect(dialog.getByRole('alert')).toContainText('License plate could not be accepted');
      await expect(dialog.getByRole('alert')).toBeFocused();
      await expect(dialog.getByLabel('License plate', { exact: true })).toHaveValue('TEST-RECOVERY');
      await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
      await page.screenshot({ path: `.tmp/playwright/u5-vehicle-error-${width}-${mode}.png`, timeout: 10000 });
      rejectSave = false;
      await dialog.getByRole('button', { name: 'Save Vehicle', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(dialog.getByRole('button', { name: 'Saving vehicle…', exact: true })).toBeDisabled();
      await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
      await expect.poll(() => creates).toBe(2);
      loadFailed = true;
      await expect.poll(() => Boolean(releaseCreate)).toBe(true);
      releaseCreate!();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole('alert').filter({ hasText: 'Fleet refresh failed' })).toBeVisible();
      await expect(page.getByRole('alert').filter({ hasText: 'Fleet refresh failed' })).toContainText('Last successful load:');
      await expect(page.getByRole('row').filter({ hasText: 'EXISTING' })).toBeVisible();
      loadFailed = false;
      await page.getByRole('button', { name: 'Retry vehicles' }).click();
      const row = page.getByRole('row').filter({ hasText: 'TEST-RECOVERY' });
      await expect(row).toHaveCount(1);
      await row.getByRole('button', { name: 'Edit', exact: true }).click();
      const editor = page.getByRole('dialog', { name: 'Edit Vehicle', exact: true });
      await editor.getByLabel('Model', { exact: true }).fill('Updated van');
      rejectSave = true;
      await editor.getByRole('button', { name: 'Save Vehicle', exact: true }).click();
      await expect(editor.getByRole('alert')).toContainText('Vehicle update rejected');
      await expect(editor.getByLabel('Model', { exact: true })).toHaveValue('Updated van');
      rejectSave = false;
      await editor.getByRole('button', { name: 'Save Vehicle', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(editor).toHaveCount(0);
      await expect(row).toContainText('Updated van');
      expect(vehicles).toHaveLength(2);
      expect(vehicles[1].id).toBe('vehicle-recovery-1');
      expect(creates).toBe(2);
      expect(patches).toBe(2);
      await page.screenshot({ path: `.tmp/playwright/u5-vehicle-success-${width}-${mode}.png`, timeout: 10000 });
    });
  }
}
