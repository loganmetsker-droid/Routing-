import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) {
  test(`Jobs load and create recovery at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-jobs-test' });
    await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
      id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org',
    } } }));
    await page.route('**/api/customers', route => route.fulfill({ json: { customers: [] } }));
    let loadFailed = true;
    let createFailed = true;
    let creates = 0;
    const jobs: object[] = [];
    await page.route('**/api/jobs', async route => {
      if (route.request().method() === 'POST') {
        creates++;
        if (createFailed) return route.fulfill({ status: 400, json: { message: 'Delivery address could not be validated' } });
        const job = { ...route.request().postDataJSON(), id: 'created-job-1' };
        jobs.push(job);
        return route.fulfill({ json: { job } });
      }
      return route.fulfill({ status: loadFailed ? 503 : 200, json: loadFailed ? { message: 'Unavailable' } : { jobs } });
    });
    await page.goto('/jobs?dataMode=live');
    await expect(page.getByRole('heading', { name: 'Jobs unavailable' })).toBeVisible();
    await expect(page.getByTestId('jobs-page')).toHaveCount(0);
    loadFailed = false;
    await page.getByRole('button', { name: 'Retry jobs' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('jobs-page')).toBeVisible();
    await page.getByRole('button', { name: 'New job', exact: false }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'Customer name', exact: true }).fill('Recovery customer');
    await dialog.getByRole('textbox', { name: 'Delivery address', exact: true }).fill('123 Main Street');
    await dialog.getByRole('button', { name: 'Create Job', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Delivery address could not be validated');
    await expect(dialog.getByRole('textbox', { name: 'Customer name', exact: true })).toHaveValue('Recovery customer');
    await expect(dialog.getByRole('textbox', { name: 'Delivery address', exact: true })).toHaveValue('123 Main Street');
    await dialog.getByRole('alert').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `.tmp/playwright/jobs-create-error-${width}.png`, fullPage: true });
    createFailed = false;
    await dialog.getByRole('button', { name: 'Create Job', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('jobs-page')).toContainText('Recovery customer');
    expect(creates).toBe(2);
    expect(jobs).toHaveLength(1);
  });
}
