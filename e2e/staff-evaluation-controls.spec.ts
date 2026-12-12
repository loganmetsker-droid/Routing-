import { expect, test } from '@playwright/test';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate local staff preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5192' });

const organizationId = '18d6184d-b43b-4d9d-8266-4e73766eb0b1';
const eventId = 'a4d0c93b-538b-4784-bd91-460e57beb19f';
const envelope = (data: unknown) => ({ data, meta: {}, error: null });
const organization = {
  id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet',
  serviceAccess: { status: 'active', version: 0, reason: null, changedAt: null, changedByUserId: null },
  billing: { state: 'unknown', source: 'not_refreshed', checkedAt: null },
};
const noEvaluation = () => ({ organizationId, asOf: new Date().toISOString(), state: 'none', latest: null });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
  await page.route('**/api/staff/organizations', (route) => route.fulfill({ json: envelope({ organizations: [organization], nextCursor: null }) }));
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) => route.fulfill({ json: envelope(organization) }));
});

test('approval requires review, supports Escape, and confirms only after fresh readback', async ({ page }, testInfo) => {
  let writes = 0;
  let latest: Record<string, unknown> | null = null;
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations/latest`, (route) =>
    route.fulfill({ json: envelope(latest ? { organizationId, asOf: new Date().toISOString(), state: 'active', latest } : noEvaluation()) }));
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations`, (route) => {
    writes += 1;
    const body = route.request().postDataJSON();
    expect(body.expectedPreviousEventId).toBeNull();
    latest = { id: eventId, kind: body.kind, effectiveAt: body.effectiveAt,
      scheduledEndAt: body.scheduledEndAt, approvalReference: body.approvalReference,
      reason: body.reason, recordedAt: new Date().toISOString() };
    return route.fulfill({ json: envelope({ id: eventId, organizationId, kind: body.kind,
      effectiveAt: body.effectiveAt, scheduledEndAt: body.scheduledEndAt }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Approved evaluation for organization' });
  await expect(section.getByText('Status: none')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('evaluation-desktop.png'), fullPage: true });

  await section.getByRole('button', { name: 'Record approval' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record approved evaluation?' });
  const effectiveAt = new Date(Date.now() - 60_000).toISOString();
  const scheduledEndAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
  await dialog.getByRole('textbox', { name: 'Effective time with timezone' }).fill(effectiveAt);
  await dialog.getByRole('textbox', { name: 'Scheduled end with timezone' }).fill(scheduledEndAt);
  await dialog.getByRole('textbox', { name: 'Approval or closure reference' }).fill('PILOT-APPROVAL-12');
  await dialog.getByRole('textbox', { name: 'Decision reason' }).fill('Owner approved this bounded pilot evaluation.');
  await expect(dialog.getByRole('button', { name: 'Confirm evaluation decision' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Review decision' }).click();
  await expect(dialog.getByRole('button', { name: 'Confirm evaluation decision' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).focus();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(writes).toBe(0);

  await section.getByRole('button', { name: 'Record approval' }).click();
  await dialog.getByRole('textbox', { name: 'Effective time with timezone' }).fill(effectiveAt);
  await dialog.getByRole('textbox', { name: 'Scheduled end with timezone' }).fill(scheduledEndAt);
  await dialog.getByRole('textbox', { name: 'Approval or closure reference' }).fill('PILOT-APPROVAL-12');
  await dialog.getByRole('textbox', { name: 'Decision reason' }).fill('Owner approved this bounded pilot evaluation.');
  await dialog.getByRole('button', { name: 'Review decision' }).click();
  await dialog.getByRole('textbox', { name: 'Approval or closure reference' }).fill('PILOT-APPROVAL-13');
  await expect(dialog.getByRole('button', { name: 'Confirm evaluation decision' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Review decision' }).click();
  await page.screenshot({ path: testInfo.outputPath('evaluation-confirm-desktop.png'), fullPage: true });
  await dialog.getByRole('button', { name: 'Confirm evaluation decision' }).click();
  await expect(section.getByRole('status')).toContainText('saved and verified');
  await expect(section.getByText('Status: active')).toBeVisible();
  expect(writes).toBe(1);
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['authToken']);

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.screenshot({ path: testInfo.outputPath('evaluation-tablet.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('evaluation-mobile.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('stale write never claims success', async ({ page }) => {
  let writes = 0;
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations/latest`, (route) =>
    route.fulfill({ json: envelope(noEvaluation()) }));
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations`, (route) => {
    writes += 1;
    return route.fulfill({ status: 409, json: { message: 'Evaluation history changed' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Approved evaluation for organization' });
  await section.getByRole('button', { name: 'Record approval' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record approved evaluation?' });
  await dialog.getByRole('textbox', { name: 'Effective time with timezone' }).fill(new Date(Date.now() - 60_000).toISOString());
  await dialog.getByRole('textbox', { name: 'Scheduled end with timezone' }).fill(new Date(Date.now() + 86_400_000).toISOString());
  await dialog.getByRole('textbox', { name: 'Approval or closure reference' }).fill('PILOT-APPROVAL-12');
  await dialog.getByRole('textbox', { name: 'Decision reason' }).fill('Owner approved this bounded pilot evaluation.');
  await dialog.getByRole('button', { name: 'Review decision' }).click();
  await dialog.getByRole('button', { name: 'Confirm evaluation decision' }).click();
  await expect(section.getByRole('alert')).toContainText('could not be confirmed');
  await expect(section.getByText('Status: none')).toHaveCount(0);
  await expect(section.getByRole('status')).toHaveCount(0);
  expect(writes).toBe(1);
});

test('early end requires prior event, confirmation, and fresh ended readback', async ({ page }) => {
  const priorId = '1013d8bb-9468-4f5d-b60b-8dd365ed05af';
  let latest: Record<string, unknown> = { id: priorId, kind: 'approved',
    effectiveAt: new Date(Date.now() - 86_400_000).toISOString(),
    scheduledEndAt: new Date(Date.now() + 86_400_000).toISOString(),
    approvalReference: 'PILOT-APPROVAL-11', reason: 'Approved by the Trovan pilot owner.',
    recordedAt: new Date().toISOString() };
  let writes = 0;
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations/latest`, (route) =>
    route.fulfill({ json: envelope({ organizationId, asOf: new Date().toISOString(),
      state: latest.kind === 'ended' ? 'ended' : 'active', latest }) }));
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations`, (route) => {
    writes += 1;
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ kind: 'ended', expectedPreviousEventId: priorId,
      scheduledEndAt: null, approvalReference: 'PILOT-CLOSE-11' });
    latest = { id: eventId, kind: 'ended', effectiveAt: body.effectiveAt,
      scheduledEndAt: null, approvalReference: body.approvalReference,
      reason: body.reason, recordedAt: new Date().toISOString() };
    return route.fulfill({ json: envelope({ id: eventId, organizationId, kind: body.kind,
      effectiveAt: body.effectiveAt, scheduledEndAt: null }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Approved evaluation for organization' });
  await expect(section.getByText('Status: active')).toBeVisible();
  await section.getByRole('button', { name: 'End evaluation' }).click();
  const dialog = page.getByRole('dialog', { name: 'End approved evaluation?' });
  await dialog.getByRole('textbox', { name: 'Effective time with timezone' }).fill(new Date().toISOString());
  await dialog.getByRole('textbox', { name: 'Approval or closure reference' }).fill('PILOT-CLOSE-11');
  await dialog.getByRole('textbox', { name: 'Decision reason' }).fill('The agreed evaluation ended early at owner request.');
  await expect(dialog.getByRole('button', { name: 'Confirm evaluation decision' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Review decision' }).click();
  await dialog.getByRole('button', { name: 'Confirm evaluation decision' }).click();
  await expect(section.getByRole('status')).toContainText('end was saved and verified');
  await expect(section.getByText('Status: ended')).toBeVisible();
  await expect(section.getByRole('button', { name: 'End evaluation' })).toHaveCount(0);
  expect(writes).toBe(1);
});

test('successful write response without matching fresh readback is not success', async ({ page }) => {
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations/latest`, (route) =>
    route.fulfill({ json: envelope(noEvaluation()) }));
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations`, (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({ json: envelope({ id: eventId, organizationId, kind: body.kind,
      effectiveAt: body.effectiveAt, scheduledEndAt: body.scheduledEndAt }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Approved evaluation for organization' });
  await section.getByRole('button', { name: 'Record approval' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record approved evaluation?' });
  await dialog.getByRole('textbox', { name: 'Effective time with timezone' }).fill(new Date(Date.now() - 60_000).toISOString());
  await dialog.getByRole('textbox', { name: 'Scheduled end with timezone' }).fill(new Date(Date.now() + 86_400_000).toISOString());
  await dialog.getByRole('textbox', { name: 'Approval or closure reference' }).fill('PILOT-APPROVAL-12');
  await dialog.getByRole('textbox', { name: 'Decision reason' }).fill('Owner approved this bounded pilot evaluation.');
  await dialog.getByRole('button', { name: 'Review decision' }).click();
  await dialog.getByRole('button', { name: 'Confirm evaluation decision' }).click();
  await expect(section.getByRole('alert')).toContainText('Fresh evaluation history did not confirm');
  await expect(section.getByRole('status')).toHaveCount(0);
  await expect(section.getByText('Status: none')).toHaveCount(0);
});

test('disabled evaluation source leaves no approval action', async ({ page }) => {
  await page.route(`**/api/staff/revenue/organizations/${organizationId}/evaluations/latest`, (route) =>
    route.fulfill({ status: 503, json: { message: 'Evaluation source disabled' } }));
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Approved evaluation for organization' });
  await expect(section.getByRole('alert')).toContainText('not enabled');
  await expect(section.getByRole('button', { name: 'Record approval' })).toHaveCount(0);
});
