import { expect, test } from '@playwright/test';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate local staff preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5192' });

const envelope = (data: unknown) => ({ data, meta: {}, error: null });
const overview = () => ({ asOf: new Date().toISOString(), currency: 'USD',
  source: 'approved_signed_order_terms', contractedMrrCents: 79_900,
  contractedArrCents: 958_800, contractedCustomers: 1, newContractedCustomers30d: 1,
  collectedRecurring: { state: 'unavailable', reason: 'verified_invoice_line_reconciliation_pending' },
  approvedEvaluations: { state: 'unavailable', reason: 'approved_evaluation_source_pending' } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
  await page.route('**/api/staff/organizations', (route) => route.fulfill({ json: envelope({ organizations: [], nextCursor: null }) }));
});

test('invoice evidence shows the same company in both counts, and clears old facts if refresh fails', async ({ page }, testInfo) => {
  const now = new Date();
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  await page.route('**/api/staff/revenue/overview', (route) => route.fulfill({ json: envelope(overview()) }));
  let checks = 0;
  await page.route(/\/api\/staff\/revenue\/overview\?invoiceEvidence=true$/, (route) => {
    if (++checks === 2) return route.fulfill({ json: envelope({ state: 'available', items: [], total: 2 }) });
    return route.fulfill({ json: envelope({ state: 'available', checkedAt: now.toISOString(),
      mode: 'test', paidWindowDays: 45, paidCompanies: 1, pastDueCompanies: 1, unverifiedCompanies: 1,
      total: 2, items: [{ organizationId: 'synthetic-company', organizationName: 'Example Fleet',
        paid: { state: 'verified', invoiceId: 'in_paid123', amountCents: 39900, invoiceDate: daysAgo(3) },
        pastDue: { state: 'verified', invoiceId: 'in_due456', amountCents: 12425, invoiceDate: daysAgo(40) },
      }, { organizationId: 'unbound-company', organizationName: 'Unbound Fleet',
        paid: { state: 'unverified' }, pastDue: { state: 'not_found' } }],
    }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Overview' }).click();
  const section = page.getByRole('region', { name: 'Company invoice evidence' });
  const check = section.getByRole('button', { name: 'Check invoice evidence' });
  await check.focus();
  await page.keyboard.press('Enter');
  await expect(section.getByText('Paid companies · 1 verified · 1 unverified', { exact: true })).toBeVisible();
  await expect(section.getByText('Past-due companies · 1 verified · 0 unverified', { exact: true })).toBeVisible();
  await expect(section.getByText(/in_paid123/)).toContainText('Created');
  await expect(section.getByText(/in_due456/)).toContainText('Due');
  await expect(section.getByText(/invoice created in the last 45 days/)).toBeVisible();
  await expect(section.getByText('Unverified', { exact: true })).toHaveCount(1);
  await expect(section.getByText('No qualifying invoice', { exact: true })).toHaveCount(1);
  await expect(section.getByText(/Stripe test mode/)).toBeVisible();
  for (const [name, width, height] of [['desktop', 1440, 960], ['tablet', 820, 1024], ['mobile', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await section.screenshot({ path: testInfo.outputPath(`invoice-evidence-${name}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await section.screenshot({ path: testInfo.outputPath('invoice-evidence-dark-preference.png') });
  await section.getByRole('button', { name: 'Refresh invoice evidence' }).click();
  await expect(section.getByRole('alert')).toContainText('could not be verified');
  await expect(section.getByText(/in_paid123|in_due456/)).toHaveCount(0);
  await expect(section.getByText(/companies · \d+ verified/i)).toHaveCount(0);
  await expect(page.getByText('$799')).toBeVisible();
});

test('zero verified is distinguished from zero overdue when evidence is incomplete', async ({ page }) => {
  await page.route('**/api/staff/revenue/overview', (route) => route.fulfill({ json: envelope(overview()) }));
  await page.route(/\/api\/staff\/revenue\/overview\?invoiceEvidence=true$/, (route) =>
    route.fulfill({ json: envelope({ state: 'available', checkedAt: new Date().toISOString(),
      mode: 'test', paidWindowDays: 45, paidCompanies: 0, pastDueCompanies: 0, unverifiedCompanies: 1,
      total: 1, items: [{ organizationId: 'example', organizationName: 'Example Fleet',
        paid: { state: 'not_found' }, pastDue: { state: 'unverified' } }],
    }) }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Overview' }).click();
  const section = page.getByRole('region', { name: 'Company invoice evidence' });
  await section.getByRole('button', { name: 'Check invoice evidence' }).click();
  await expect(section.getByText('Paid companies · 0 verified · 0 unverified', { exact: true })).toBeVisible();
  await expect(section.getByText('Past-due companies · 0 verified · 1 unverified', { exact: true })).toBeVisible();
});

test('overview labels contracted run rate separately from unavailable collections and fits mobile', async ({ page }, testInfo) => {
  await page.route('**/api/staff/revenue/overview', (route) => route.fulfill({ json: envelope(overview()) }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(page.getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  const section = page.getByRole('region', { name: 'Company revenue overview' });
  await expect(section.getByText('$799')).toBeVisible();
  await expect(section.getByText('$9,588')).toBeVisible();
  await expect(section.getByText('Unavailable until Stripe invoice-line and refund reconciliation is verified.')).toBeVisible();
  await expect(section.getByText('Unavailable until an approved evaluation source is recorded.')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('staff-revenue-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(section.getByText('$799')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator('header').count()).toBe(1);
  await page.screenshot({ path: testInfo.outputPath('staff-revenue-mobile.png') });
  await section.getByText('Net collected recurring · last 30 days', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-revenue-mobile-bottom.png') });
});

test('verified collections display exact cents and are never conflated with contracted MRR', async ({ page }, testInfo) => {
  const snapshot = overview();
  const collectedRecurring = { state: 'available', source: 'verified_stripe_invoice_payments',
    amountCents: 39_945, windowStart: new Date(Date.parse(snapshot.asOf) - 30 * 86_400_000).toISOString(),
    windowEnd: snapshot.asOf, mode: 'test' };
  await page.route('**/api/staff/revenue/overview', (route) => route.fulfill({ json: envelope({
    ...snapshot, collectedRecurring,
  }) }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Overview' }).click();
  const section = page.getByRole('region', { name: 'Company revenue overview' });
  await expect(section.getByText('Net collected recurring · last 30 days')).toBeVisible();
  await expect(section.getByText('$399.45')).toBeVisible();
  await expect(section.getByText('$799')).toBeVisible();
  await expect(section.getByText('Verified recurring payments less full refunds, excluding tax; not contracted MRR')).toBeVisible();
  await expect(section.getByText('Stripe test mode — not actual customer collections')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('collected-recurring-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(section.getByText('$399.45')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('collected-recurring-mobile.png'), fullPage: true });
});

test('a refund of older recurring cash can display a negative net without changing MRR', async ({ page }, testInfo) => {
  const snapshot = overview();
  await page.route('**/api/staff/revenue/overview', (route) => route.fulfill({ json: envelope({
    ...snapshot, collectedRecurring: { state: 'available', source: 'verified_stripe_invoice_payments',
      amountCents: -10_000, windowStart: new Date(Date.parse(snapshot.asOf) - 30 * 86_400_000).toISOString(),
      windowEnd: snapshot.asOf, mode: 'test' },
  }) }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Overview' }).click();
  const section = page.getByRole('region', { name: 'Company revenue overview' });
  await expect(section.getByText('Net collected recurring · last 30 days')).toBeVisible();
  await expect(section.getByText('-$100.00')).toBeVisible();
  await expect(section.getByText('$799')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('collected-recurring-negative-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(section.getByText('-$100.00')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('collected-recurring-negative-mobile.png'), fullPage: true });
});

test('failed refresh clears previously displayed financial figures', async ({ page }) => {
  let reads = 0;
  await page.route('**/api/staff/revenue/overview', (route) => {
    reads += 1;
    return reads === 1 ? route.fulfill({ json: envelope(overview()) })
      : route.fulfill({ status: 503, json: { message: 'Approved pilot order ledger is not enabled' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Overview' }).click();
  const section = page.getByRole('region', { name: 'Company revenue overview' });
  await expect(page.getByRole('button', { name: 'Overview' })).toHaveCSS('color', 'rgb(40, 104, 71)');
  await expect(section.getByText('$799')).toBeVisible();
  await section.getByRole('button', { name: 'Refresh figures' }).click();
  await expect(section.getByText('$799')).toHaveCount(0);
  await expect(section.getByRole('alert')).toContainText('not enabled');
});

test('overview shows recorded approved evaluations without calling them trials or cash', async ({ page }, testInfo) => {
  await page.route('**/api/staff/revenue/overview', (route) => route.fulfill({ json: envelope({
    ...overview(), approvedEvaluations: { state: 'available', activeCount: 2, newApproved30d: 3 },
  }) }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Overview' }).click();
  const section = page.getByRole('region', { name: 'Company revenue overview' });
  await expect(section.getByText('Active, manually approved · 3 new approvals in 30 days')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Overview' })).toHaveCSS('color', 'rgb(40, 104, 71)');
  await expect(section.getByText('Approved evaluations')).toBeVisible();
  await expect(section.getByText('Unavailable until Stripe invoice-line and refund reconciliation is verified.')).toBeVisible();
  await expect(section.getByText(/free trial/i)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('approved-evaluations-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.reload();
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(section.getByText('Active, manually approved · 3 new approvals in 30 days')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('approved-evaluations-tablet.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(section.getByText('Active, manually approved · 3 new approvals in 30 days')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('approved-evaluations-mobile.png'), fullPage: true });
});
