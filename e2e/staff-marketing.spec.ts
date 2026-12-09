import { expect, test } from '@playwright/test';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate staff preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5192' });

const envelope = (data: unknown) => ({ data, meta: {}, error: null });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
  await page.route('**/api/staff/organizations', (route) => route.fulfill({
    json: envelope({ organizations: [], nextCursor: null }),
  }));
});

test('staff can review and update a website request only after readback', async ({ page }, testInfo) => {
  let status = 'new';
  const lead = () => ({
    id: 'lead-1', name: 'Avery Lane', workEmail: 'avery@example.test',
    company: 'Northstar Logistics', fleetSize: '11-50', requestType: 'Book demo',
    source: 'trytrovan.com', status, notificationStatus: 'sent',
    createdAt: '2026-09-23T12:00:00.000Z', updatedAt: '2026-09-23T12:00:00.000Z',
  });
  await page.route('**/api/marketing-leads', (route) => route.fulfill({
    json: envelope({ items: [lead()], total: 1 }),
  }));
  await page.route('**/api/marketing-leads/lead-1', async (route) => {
    status = (route.request().postDataJSON() as { status: string }).status;
    await route.fulfill({ json: envelope({ lead: lead() }) });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Website requests' }).click();
  await expect(page.getByRole('heading', { name: 'Northstar Logistics' })).toBeVisible();
  await expect(page.getByText('avery@example.test')).toBeVisible();
  await page.getByRole('combobox', { name: 'Status for Northstar Logistics' }).click();
  await page.getByRole('option', { name: 'contacted' }).click();
  await expect(page.getByRole('status')).toContainText('Northstar Logistics is now contacted.');
  await expect(page.getByRole('combobox', { name: 'Status for Northstar Logistics' })).toHaveText('contacted');
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Website requests' })).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: testInfo.outputPath('staff-leads-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 820, height: 1024 });
  await expect(page.getByRole('heading', { name: 'Northstar Logistics' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-leads-tablet.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: 'Northstar Logistics' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-leads-mobile.png'), fullPage: true });
});

test('staff sees bounce records without recipient hashes', async ({ page }, testInfo) => {
  await page.route('**/api/marketing-leads/postmark/bounces', (route) => route.fulfill({
    json: envelope({ items: [{
      id: 'bounce-1', messageId: 'message-1', bounceType: 'HardBounce',
      bounceName: 'Hard bounce', leadId: 'lead-1', inactive: true,
      recipientHash: 'private-hash-should-not-render', createdAt: '2026-09-23T12:10:00.000Z',
    }], total: 1 }),
  }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Email delivery' }).click();
  await expect(page.getByRole('button', { name: 'Email delivery' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: 'Organizations' })).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: 'Organizations' })).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
  await expect(page.getByRole('heading', { name: 'Hard bounce' })).toBeVisible();
  await expect(page.getByText('Recipient marked inactive by Postmark')).toBeVisible();
  await expect(page.getByText('private-hash-should-not-render')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('staff-bounces-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.getByRole('heading', { name: 'Hard bounce' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-bounces-mobile-dark-preference.png'), fullPage: true });
});

test('a truncated bounce list shows unavailable and a keyboard retry can confirm empty', async ({ page }) => {
  let reads = 0;
  await page.route('**/api/marketing-leads/postmark/bounces', (route) => route.fulfill({
    json: envelope({ items: [], total: ++reads === 1 ? 1 : 0 }),
  }));

  await page.goto('/');
  const tab = page.getByRole('button', { name: 'Email delivery' });
  await tab.focus();
  await tab.press('Enter');
  const section = page.getByRole('region', { name: 'Email delivery' });
  await expect(section.getByRole('alert')).toContainText('did not match');
  await expect(section.getByText('No records to review.')).toHaveCount(0);
  const refresh = section.getByRole('button', { name: 'Refresh' });
  await refresh.focus();
  await refresh.press('Enter');
  await expect(section.getByText('No records to review.')).toBeVisible();
  await expect(section.getByRole('alert')).toHaveCount(0);
});

test('a denied staff lead request shows an error, not cached leads', async ({ page }) => {
  await page.route('**/api/marketing-leads', (route) => route.fulfill({
    status: 403, json: { message: 'Forbidden' },
  }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Website requests' }).click();
  await expect(page.getByRole('alert')).toContainText('not approved for Trovan staff access');
  await expect(page.getByRole('heading', { name: 'Northstar Logistics' })).toHaveCount(0);
});

test('staff looks up and closes a separate website receipt only after exact readback', async ({ page }, testInfo) => {
  const id = '17589f5e-7b96-4d1f-980f-1104dd86bcdf';
  const version = '2026-11-24T10:15:00.000Z';
  let status = 'new';
  let writes = 0;
  await page.route('**/api/marketing-leads', route => route.fulfill({ json: envelope({ leads: [] }) }));
  await page.route('**/api/marketing-leads/website/' + id, route => {
    if (route.request().method() === 'PATCH') {
      expect(route.request().postDataJSON()).toEqual({ updatedAt: version });
      writes++;
      status = 'closed';
    }
    return route.fulfill({ json: envelope({ receipt: {
      id, source: 'website', company: 'Sample Website Fleet', requestType: 'Support',
      status, createdAt: version, updatedAt: version, notificationStatus: 'pending',
    } }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Website requests' }).click();
  const region = page.getByRole('region', { name: 'Website receipts', exact: true });
  await region.getByRole('textbox', { name: 'Website receipt ID' }).fill(id);
  await region.getByRole('textbox', { name: 'Website receipt ID' }).press('Enter');
  await expect(region.getByText(/Status: new/)).toBeVisible();
  await region.getByRole('button', { name: 'Close website receipt' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).press('Enter');
  expect(writes).toBe(0);
  await expect(region.getByRole('button', { name: 'Close website receipt' })).toBeFocused();
  await region.getByRole('button', { name: 'Close website receipt' }).press('Enter');
  await page.getByRole('button', { name: 'Confirm close' }).press('Enter');
  await expect(region.getByRole('status')).toContainText('Fresh readback confirmed');
  await expect(region.getByText(/Status: closed/)).toBeVisible();
  expect(writes).toBe(1);
  await page.screenshot({ path: testInfo.outputPath('website-receipt-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('website-receipt-mobile.png'), fullPage: true });
});

test('an unavailable website source does not erase legacy requests or look like a missing receipt', async ({ page }) => {
  const id = '17589f5e-7b96-4d1f-980f-1104dd86bcdf';
  await page.route('**/api/marketing-leads', route => route.fulfill({ json: envelope({ leads: [{
    id: 'legacy', company: 'Legacy Fleet', name: 'Demo Contact', workEmail: 'fixture@example.test',
    fleetSize: '5–15', requestType: 'Book demo', status: 'new', notificationStatus: 'skipped',
    createdAt: '2026-11-24T10:15:00.000Z',
  }] }) }));
  await page.route('**/api/marketing-leads/website/' + id, route => route.fulfill({ status: 503, json: {} }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Website requests' }).click();
  const region = page.getByRole('region', { name: 'Website receipts', exact: true });
  await region.getByRole('textbox', { name: 'Website receipt ID' }).fill(id);
  await region.getByRole('button', { name: 'Find receipt' }).click();
  await expect(region.getByRole('alert')).toContainText('unavailable');
  await expect(region.getByText(/No website receipt matches/)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Legacy Fleet' })).toBeVisible();
});
