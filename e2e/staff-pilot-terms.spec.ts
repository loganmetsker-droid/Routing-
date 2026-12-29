import { expect, test, type Locator, type Page } from '@playwright/test';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate local staff origin is required.');
if (staffUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(staffUrl).hostname)) {
  throw new Error('Signed-terms fixtures must only run against a local staff preview.');
}
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5269' });

const org = '18d6184d-b43b-4d9d-8266-4e73766eb0b1';
const eventId = 'a4d0c93b-538b-4784-bd91-460e57beb19f';
const priorId = '01a98fb4-0861-4f3e-ab00-a7fd7dab727a';
const asOf = '2026-11-18T17:00:00Z';
const effectiveAt = '2026-11-18T10:00:00-06:00';
const hash = 'b'.repeat(64);
const termsPath = `**/api/staff/revenue/organizations/${org}/pilot-terms`;
const organization = {
  id: org, name: 'Synthetic Fleet', slug: 'synthetic-fleet',
  serviceAccess: { status: 'active', version: 0, reason: null, changedAt: null, changedByUserId: null },
  billing: { state: 'unknown', source: 'not_refreshed', checkedAt: null },
};
const envelope = (data: unknown) => ({ data, meta: {}, error: null });

type TermEvent = {
  id: string;
  kind: 'contract' | 'terminated';
  effectiveAt: string;
  documentReference: string;
  documentSha256: string;
  monthlyBaseCents: number;
  recurringDiscountCents: number;
};
type Outcome = 'match' | 'stale' | 'unconfirmed' | 'forbidden' | 'off';

async function fixtures(page: Page, outcome: Outcome = 'match', first: TermEvent | null = null) {
  let reads = 0;
  const writes: unknown[] = [];
  let latest = first;
  let effective = first;
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: { message: 'Not a fixture path' } }));
  await page.route('**/api/staff/organizations', route => route.fulfill({
    json: envelope({ organizations: [organization], nextCursor: null }),
  }));
  await page.route(`**/api/staff/organizations/${org}`, route => route.fulfill({ json: envelope(organization) }));
  await page.route(`**/api/staff/revenue/organizations/${org}/evaluations/latest`, route =>
    route.fulfill({ status: 503, json: { message: 'Evaluation source disabled' } }));
  await page.route(termsPath + '/latest', route => {
    reads += 1;
    if (outcome === 'forbidden' || outcome === 'off') return route.fulfill({
      status: outcome === 'forbidden' ? 403 : 503, json: { message: 'Signed terms unavailable' },
    });
    return route.fulfill({ json: envelope({ organizationId: org, currency: 'USD', asOf, latest, effective }) });
  });
  await page.route(termsPath, route => {
    const input = route.request().postDataJSON();
    writes.push(input);
    if (outcome === 'stale') return route.fulfill({ status: 409, json: { message: 'Pilot terms changed' } });
    const { kind, effectiveAt: effectiveTime, monthlyBaseCents, recurringDiscountCents,
      documentReference, documentSha256 } = input;
    const saved: TermEvent = { id: eventId, kind, effectiveAt: new Date(effectiveTime).toISOString(),
      monthlyBaseCents, recurringDiscountCents, documentReference, documentSha256 };
    if (outcome === 'match') {
      latest = saved;
      if (Date.parse(saved.effectiveAt) <= Date.parse(asOf)) effective = saved;
    }
    return route.fulfill({ status: 201, json: envelope({ id: saved.id, organizationId: org,
      kind, effectiveAt: saved.effectiveAt, monthlyBaseCents, recurringDiscountCents }) });
  });
  await page.route('**/api/staff/revenue/overview', route => {
    const cents = effective?.kind === 'contract' ? effective.monthlyBaseCents - effective.recurringDiscountCents : 0;
    return route.fulfill({ json: envelope({ asOf, currency: 'USD', source: 'approved_signed_order_terms',
      contractedMrrCents: cents, contractedArrCents: cents * 12,
      contractedCustomers: cents ? 1 : 0, newContractedCustomers30d: cents ? 1 : 0,
      collectedRecurring: { state: 'unavailable', reason: 'collections_source_disabled' },
      approvedEvaluations: { state: 'unavailable', reason: 'evaluations_source_disabled' } }) });
  });
  return { writes, reads: () => reads };
}

async function openTerms(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const region = page.getByRole('region', { name: 'Signed pilot terms' });
  await expect(region).toBeVisible();
  return region;
}

async function fillTerms(dialog: Locator, time = effectiveAt) {
  await dialog.getByRole('textbox', { name: 'Effective time with timezone' }).fill(time);
  await dialog.getByRole('textbox', { name: 'Signed document reference' }).fill('ORDER-TEST-23');
  await dialog.getByRole('textbox', { name: 'Document SHA-256' }).fill(hash);
  await dialog.getByRole('textbox', { name: 'Monthly base (USD)' }).fill('399.00');
  await dialog.getByRole('textbox', { name: 'Recurring discount (USD)' }).fill('10.01');
}

test('dialog entrance never moves a mobile user back to the date after navigating to the discount', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await fixtures(page);
  const region = await openTerms(page);
  await region.getByRole('button', { name: 'Load signed terms' }).click();
  // Move focus as soon as the form mounts, before the entrance animation ends.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const inputs = document.querySelectorAll<HTMLInputElement>('[role=dialog] input:not([type=hidden])');
      if (inputs.length !== 5) return;
      observer.disconnect();
      inputs[4].focus();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await region.getByRole('button', { name: 'Record signed terms' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record signed terms' });
  const discount = dialog.getByRole('textbox', { name: 'Recurring discount (USD)' });
  await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
  await expect(discount).toBeFocused({ timeout: 2000 });
  await page.keyboard.type('10.01');
  await expect(discount).toHaveValue('10.01');
  await expect(dialog.getByRole('textbox', { name: 'Effective time with timezone' })).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(fixture.writes).toHaveLength(0);
});

test('signed terms require keyboard review and reflect exact cents only after matching readback', async ({ page }, info) => {
  const fixture = await fixtures(page);
  const region = await openTerms(page);
  expect(fixture.reads()).toBe(0);
  await region.getByRole('button', { name: 'Load signed terms' }).press('Enter');
  await expect(region.getByText('No signed terms recorded.')).toBeVisible();
  await region.getByRole('button', { name: 'Record signed terms' }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Record signed terms' });
  await expect(dialog.getByRole('textbox', { name: 'Effective time with timezone' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Review terms' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(fixture.writes).toHaveLength(0);
  await region.getByRole('button', { name: 'Record signed terms' }).press('Enter');
  await fillTerms(dialog);
  await dialog.getByRole('textbox', { name: 'Recurring discount (USD)' }).fill('10.011');
  await expect(dialog.getByRole('button', { name: 'Review terms' })).toBeDisabled();
  await dialog.getByRole('textbox', { name: 'Recurring discount (USD)' }).fill('10.01');
  await dialog.getByRole('button', { name: 'Review terms' }).press('Enter');
  await expect(dialog.getByText('Review for Synthetic Fleet', { exact: true })).toBeVisible();
  await expect(dialog.getByText('$388.99', { exact: false })).toBeVisible();
  expect(fixture.writes).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Confirm signed terms' }).press('Enter');
  await expect(region.getByRole('status')).toContainText('Signed terms saved and verified');
  await expect(region.getByText('$388.99 / month')).toBeVisible();
  expect(fixture.writes).toEqual([{ kind: 'contract', effectiveAt,
    documentReference: 'ORDER-TEST-23', documentSha256: hash, monthlyBaseCents: 39_900,
    recurringDiscountCents: 1_001, expectedPreviousEventId: null }]);
  expect(fixture.reads()).toBe(2);
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage))).toEqual(['authToken']);
  await region.screenshot({ path: info.outputPath('verified-signed-terms.png') });
  await page.getByRole('navigation', { name: 'Company operations' }).getByRole('button', { name: 'Overview' }).click();
  const overview = page.getByRole('region', { name: 'Company revenue overview' });
  await expect(overview.getByText('$388.99', { exact: true })).toBeVisible();
  await expect(overview.getByText('$4,667.88', { exact: true })).toBeVisible();
  await expect(overview.getByText(/Unavailable until Stripe invoice-line/)).toBeVisible();
});

for (const outcome of ['stale', 'unconfirmed'] as const) {
  test(`${outcome} signed terms never claim success or offer blind retry`, async ({ page }) => {
    const fixture = await fixtures(page, outcome);
    const region = await openTerms(page);
    await region.getByRole('button', { name: 'Load signed terms' }).click();
    await region.getByRole('button', { name: 'Record signed terms' }).click();
    const dialog = page.getByRole('dialog', { name: 'Record signed terms' });
    await fillTerms(dialog);
    await dialog.getByRole('button', { name: 'Review terms' }).click();
    await dialog.getByRole('button', { name: 'Confirm signed terms' }).click();
    await expect(region.getByRole('alert')).toContainText(outcome === 'stale' ? 'Terms changed' : 'could not be confirmed');
    await expect(region.getByRole('status')).toHaveCount(0);
    await expect(region.getByRole('button', { name: 'Record signed terms' })).toHaveCount(0);
    expect(fixture.writes).toHaveLength(1);
  });
}

for (const outcome of ['forbidden', 'off'] as const) {
  test(`${outcome} ledger hides all write actions`, async ({ page }) => {
    const fixture = await fixtures(page, outcome);
    const region = await openTerms(page);
    await region.getByRole('button', { name: 'Load signed terms' }).click();
    await expect(region.getByRole('alert')).toContainText(outcome === 'forbidden' ? 'not approved' : 'unavailable');
    await expect(region.getByRole('button', { name: 'Record signed terms' })).toHaveCount(0);
    expect(fixture.writes).toHaveLength(0);
  });
}

test('scheduled termination uses prior event without replacing effective terms early', async ({ page }) => {
  const fixture = await fixtures(page, 'match', { id: priorId, kind: 'contract', effectiveAt,
    documentReference: 'ORDER-TEST-22', documentSha256: hash, monthlyBaseCents: 39_900, recurringDiscountCents: 0 });
  const region = await openTerms(page);
  await region.getByRole('button', { name: 'Load signed terms' }).click();
  await expect(region.getByText('$399.00 / month')).toBeVisible();
  await region.getByRole('button', { name: 'Record signed termination' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record signed termination' });
  const terminationAt = '2026-12-01T00:00:00-06:00';
  await dialog.getByRole('textbox', { name: 'Effective time with timezone' }).fill(terminationAt);
  await dialog.getByRole('textbox', { name: 'Signed document reference' }).fill('ORDER-END-TEST-22');
  await dialog.getByRole('textbox', { name: 'Document SHA-256' }).fill(hash);
  await expect(dialog.getByRole('textbox', { name: 'Monthly base (USD)' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Review terms' }).click();
  await dialog.getByRole('button', { name: 'Confirm signed termination' }).click();
  await expect(region.getByRole('status')).toContainText('Scheduled terms saved and verified');
  await expect(region.getByText('Scheduled termination', { exact: true })).toBeVisible();
  await expect(region.getByText('$399.00 / month', { exact: true })).toBeVisible();
  expect(fixture.writes[0]).toMatchObject({ kind: 'terminated', effectiveAt: terminationAt,
    monthlyBaseCents: 0, recurringDiscountCents: 0, expectedPreviousEventId: priorId });
});

for (const [width, colorScheme] of [[1536, 'light'], [898, 'light'], [390, 'light'], [390, 'dark']] as const) {
  test(`signed terms fits ${width}px ${colorScheme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await fixtures(page);
    const region = await openTerms(page);
    await region.getByRole('button', { name: 'Load signed terms' }).click();
    await region.getByRole('button', { name: 'Record signed terms' }).click();
    const dialog = page.getByRole('dialog', { name: 'Record signed terms' });
    await fillTerms(dialog);
    await dialog.getByRole('button', { name: 'Review terms' }).click();
    await expect(dialog.getByRole('button', { name: 'Confirm signed terms' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const bounds = await dialog.boundingBox();
    expect(bounds?.x).toBeGreaterThanOrEqual(0);
    expect(bounds && bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: info.outputPath(`signed-terms-${width}-${colorScheme}.png`), animations: 'disabled' });
  });
}
