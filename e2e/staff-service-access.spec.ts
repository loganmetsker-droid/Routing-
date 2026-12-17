import { expect, test } from '@playwright/test';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate staff preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5192' });

const envelope = (data: unknown) => ({ data, meta: {}, error: null });
const organizationId = '18d6184d-b43b-4d9d-8266-4e73766eb0b1';
const billing = { state: 'unknown', source: 'not_refreshed', checkedAt: null };
const organization = (status: 'active' | 'suspended', version: number) => ({
  id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet',
  serviceAccess: { status, version, reason: null, changedAt: null, changedByUserId: null },
  billing,
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
  await page.route('**/api/staff/organizations', (route) => route.fulfill({
    json: envelope({ organizations: [organization('active', 0)], nextCursor: null }),
  }));
});

async function submitSuspension(page: import('@playwright/test').Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  await page.getByRole('button', { name: 'Pause customer access' }).click();
  await page.getByRole('textbox', { name: /Required reason/ }).fill('Synthetic operator decision');
  await page.getByRole('button', { name: 'Confirm suspension' }).click();
}

test('never claims a suspension succeeded when fresh detail still reports active', async ({ page }, testInfo) => {
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) => route.fulfill({
    json: envelope(organization('active', 0)),
  }));
  await page.route(`**/api/staff/organizations/${organizationId}/service-access`, (route) => route.fulfill({
    json: envelope({ status: 'suspended', version: 1, unchanged: false }),
  }));

  await submitSuspension(page);
  await expect(page.getByRole('alert').filter({ hasText: 'could not be confirmed' })).toBeVisible();
  await expect(page.getByText('Synthetic Fleet is now active.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pause customer access' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('staff-service-unconfirmed-desktop.png'), fullPage: true });
});

test('confirms the new service state after an updated detail readback', async ({ page }, testInfo) => {
  let status: 'active' | 'suspended' = 'active';
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) => route.fulfill({
    json: envelope(organization(status, status === 'active' ? 0 : 1)),
  }));
  await page.route(`**/api/staff/organizations/${organizationId}/service-access`, (route) => {
    status = 'suspended';
    return route.fulfill({ json: envelope({ status, version: 1, unchanged: false }) });
  });

  await submitSuspension(page);
  await expect(page.getByRole('alert').filter({ hasText: 'Synthetic Fleet is now suspended.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore customer access' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('staff-service-confirmed-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: 'Restore customer access' })).toBeVisible();
  await expect(page.getByRole('banner').getByRole('button', { name: 'Sign out' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-service-confirmed-mobile.png'), fullPage: true });
});

test('a concurrent service-version conflict removes stale action controls', async ({ page }) => {
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) => route.fulfill({
    json: envelope(organization('active', 0)),
  }));
  await page.route(`**/api/staff/organizations/${organizationId}/service-access`, (route) => route.fulfill({
    status: 409, json: { message: 'Service state changed; refresh and retry' },
  }));

  await submitSuspension(page);
  await expect(page.getByRole('alert').filter({ hasText: 'The record or service state changed' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause customer access' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh list' })).toBeVisible();
});

test('a failed organization refresh removes stale service action controls', async ({ page }) => {
  let detailReads = 0;
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) => {
    detailReads += 1;
    return detailReads === 1
      ? route.fulfill({ json: envelope(organization('active', 0)) })
      : route.fulfill({ status: 503, json: { message: 'Stripe temporarily unavailable' } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  await expect(page.getByRole('button', { name: 'Pause customer access' })).toBeVisible();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: /Stripe temporarily unavailable|could not/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause customer access' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh list' })).toBeVisible();
});

test('organization list shows only the latest invoice evidence actually checked in this session', async ({ page }, testInfo) => {
  let currentBilling = { state: 'paid', source: 'stripe_live', checkedAt: '2026-09-23T12:00:00.000Z',
    invoiceId: 'in_verified', invoiceStatus: 'paid', subscriptionStatus: 'active' };
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) => route.fulfill({
    json: envelope({ ...organization('active', 0), billing: currentBilling }),
  }));

  await page.goto('/');
  await expect(page.getByText('Billing: Not refreshed')).toBeVisible();
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  await expect(page.getByText('Stripe payment verified', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /All organizations/ }).click();
  await expect(page.getByText('Billing: Stripe payment verified')).toBeVisible();
  await expect(page.getByText(/^Checked /)).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-checked-invoice-mobile.png'), fullPage: true });

  currentBilling = { ...currentBilling, state: 'unknown', source: 'provider_unavailable',
    invoiceId: '', invoiceStatus: '', subscriptionStatus: '' };
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  await expect(page.getByText('Payment is not verified.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: /All organizations/ }).click();
  await expect(page.getByText('Billing: Unknown')).toBeVisible();
  await expect(page.getByText('Billing: Stripe payment verified')).toHaveCount(0);
  await page.getByRole('button', { name: 'Refresh list' }).click();
  await expect(page.getByText('Billing: Not refreshed')).toBeVisible();
  await expect(page.getByText(/^Checked /)).toHaveCount(0);
});
