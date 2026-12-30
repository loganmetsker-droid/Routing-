import { expect, test } from '@playwright/test';
import { workspaceArea } from './helpers/staff-workspace';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate local staff preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5190' });

const organizationId = '18d6184d-b43b-4d9d-8266-4e73766eb0b1';
const sessionId = '62d4ae3e-6273-4ea0-86f4-1a89fe517050';
const exceptionId = 'e847c3e5-4f48-4cb9-b63a-6b2ee2b09cc5';
const routeId = 'c76ce909-3930-471f-940c-85a04a065a8e';
const token = 'A'.repeat(43);
const envelope = (data: unknown) => ({ data, meta: {}, error: null });
const expiry = () => new Date(Date.now() + 15 * 60_000).toISOString();
const organization = {
  id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet',
  serviceAccess: { status: 'active', version: 0, reason: null, changedAt: null, changedByUserId: null },
  billing: { state: 'unknown', source: 'not_refreshed', checkedAt: null },
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
  await page.route('**/api/staff/organizations', (route) =>
    route.fulfill({ json: envelope({ organizations: [organization], nextCursor: null }) }));
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) =>
    route.fulfill({ json: envelope(organization) }));
});

async function openSupport(page: import('@playwright/test').Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate route exception ticket');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Exceptions').click();
  return section;
}

test('staff acknowledgement requires confirmation and a fresh result; mobile dialog is usable', async ({ page }, testInfo) => {
  const expiresAt = expiry();
  const supportSession = { id: sessionId, expiresAt };
  const now = new Date().toISOString();
  let status: 'OPEN' | 'ACKNOWLEDGED' = 'OPEN';
  let revision = 1;
  let patchCalls = 0;
  let listCalls = 0;
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: now }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, async (route) => {
    expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: organization.name, slug: organization.slug, serviceTimezone: null },
      supportSession,
    }) });
    const exception = { id: exceptionId, routeId, code: 'STOP_FAILED', status, revision,
      createdAt: now, updatedAt: new Date().toISOString() };
    if (path.endsWith('/exceptions')) {
      listCalls += 1;
      return route.fulfill({ json: envelope({ exceptions: [exception], supportSession,
        limit: 50, nextCursor: null }) });
    }
    if (path.endsWith(`/${exceptionId}/acknowledge`)) {
      patchCalls += 1;
      expect(route.request().method()).toBe('PATCH');
      expect(route.request().postDataJSON()).toEqual({ expectedRevision: 1 });
      status = 'ACKNOWLEDGED'; revision = 2;
      return route.fulfill({ json: envelope({ exception: { ...exception, status, revision }, supportSession }) });
    }
    throw new Error(`Unexpected scoped path: ${path}`);
  });
  const section = await openSupport(page);
  const list = section.getByRole('region', { name: 'Unresolved support exceptions' });
  const action = list.getByRole('button', { name: /Acknowledge Stop failed on route/ });
  await expect(action).toBeVisible();
  await action.click();
  const confirm = page.getByRole('dialog', { name: 'Acknowledge open exception?' });
  await expect(confirm).toContainText('does not resolve');
  await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('staff-exception-ack-dialog-desktop.png') });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-exception-ack-dialog-tablet.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-exception-ack-dialog-mobile.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('staff-exception-ack-dialog-dark-mobile.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  expect(patchCalls).toBe(0);
  await action.focus();
  await page.keyboard.press('Enter');
  await confirm.getByRole('button', { name: 'Confirm acknowledgement' }).focus();
  await page.keyboard.press('Enter');
  await expect(confirm).toHaveCount(0);
  await expect(list.getByText('Acknowledged')).toBeVisible();
  await expect(section.getByRole('status')).toContainText('saved and verified');
  expect(patchCalls).toBe(1);
  expect(listCalls).toBe(2);
  await page.screenshot({ path: testInfo.outputPath('staff-exception-ack-result-mobile.png') });
  expect(await page.evaluate(() => Object.values(sessionStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
});

test('a stale acknowledgement clears the old list and never reports success', async ({ page }) => {
  const expiresAt = expiry();
  const supportSession = { id: sessionId, expiresAt };
  const now = new Date().toISOString();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: now }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: organization.name, slug: organization.slug, serviceTimezone: null },
      supportSession,
    }) });
    if (path.endsWith('/exceptions')) return route.fulfill({ json: envelope({
      exceptions: [{ id: exceptionId, routeId, code: 'STOP_FAILED', status: 'OPEN', revision: 1,
        createdAt: now, updatedAt: now }], supportSession, limit: 50, nextCursor: null,
    }) });
    if (path.endsWith(`/${exceptionId}/acknowledge`)) return route.fulfill({ status: 409,
      json: { error: { code: 'CONFLICT', message: 'Exception changed' } } });
    throw new Error(`Unexpected scoped path: ${path}`);
  });
  const section = await openSupport(page);
  const list = section.getByRole('region', { name: 'Unresolved support exceptions' });
  await list.getByRole('button', { name: /Acknowledge Stop failed on route/ }).click();
  await page.getByRole('dialog', { name: 'Acknowledge open exception?' })
    .getByRole('button', { name: 'Confirm acknowledgement' }).click();
  await expect(list).toHaveCount(0);
  await expect(section.getByRole('alert')).toContainText('could not be confirmed');
  await expect(section.getByRole('status')).toHaveCount(0);
});
