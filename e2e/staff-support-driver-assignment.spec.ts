import { expect, test, type Page } from '@playwright/test';
import { workspaceArea } from './helpers/staff-workspace';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate local staff preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5190' });

const organizationId = '18d6184d-b43b-4d9d-8266-4e73766eb0b1';
const sessionId = '62d4ae3e-6273-4ea0-86f4-1a89fe517050';
const routeId = 'c76ce909-3930-471f-940c-85a04a065a8e';
const vehicleId = '486de453-5fd6-4cb3-89cb-d44312850871';
const driverId = '4d04c042-a62d-43fb-a4a5-49560a9f8073';
const token = 'A'.repeat(43);
const envelope = (data: unknown) => ({ data, meta: {}, error: null });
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

test('confirms initial assignment, fresh route readback and responsive keyboard dialog', async ({ page }, testInfo) => {
  const selectErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('children` must be passed')) {
      selectErrors.push(message.text());
    }
  });
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  const meta = { id: sessionId, expiresAt };
  const before = new Date('2026-11-12T12:00:00.000Z').toISOString();
  const after = new Date('2026-11-12T12:01:00.000Z').toISOString();
  let assigned = false;
  let patchCalls = 0;
  let detailReads = 0;
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) => route.fulfill({ json: envelope({
    id: sessionId, revokedAt: new Date().toISOString(),
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: organization.name, slug: organization.slug, serviceTimezone: null },
      supportSession: meta,
    }) });
    if (path.endsWith('/routes')) return route.fulfill({ json: envelope({
      routes: [{ id: routeId, status: assigned ? 'assigned' : 'planned',
        workflowStatus: assigned ? 'ready_for_dispatch' : 'planned', vehicleId,
        driverId: assigned ? driverId : null, jobCount: 1, plannedStart: null,
        actualStart: null, updatedAt: assigned ? after : before }],
      supportSession: meta, limit: 50, nextCursor: null,
    }) });
    if (path.endsWith(`/routes/${routeId}`)) {
      detailReads += 1;
      return route.fulfill({ json: envelope({ route: { id: routeId,
        status: assigned ? 'assigned' : 'planned',
        workflowStatus: assigned ? 'ready_for_dispatch' : 'planned',
        vehicleId, driverId: assigned ? driverId : null,
        jobCount: 1, plannedStart: null, actualStart: null, dispatchedAt: null,
        completedAt: null, updatedAt: assigned ? after : before },
      jobs: [], stops: [], stopLimit: 200, stopsTruncated: false,
      limit: 100, truncated: false, supportSession: meta }) });
    }
    if (path.endsWith('/drivers')) return route.fulfill({ json: envelope({
      drivers: [{ id: driverId, firstName: 'Alex', lastName: 'Driver',
        employmentStatus: 'active', status: 'off_duty', currentVehicleId: null,
        updatedAt: before }], supportSession: meta, limit: 50, nextCursor: null,
    }) });
    if (path.endsWith(`/routes/${routeId}/driver`)) {
      patchCalls += 1;
      expect(route.request().method()).toBe('PATCH');
      expect(route.request().postDataJSON()).toEqual({ driverId, expectedUpdatedAt: before });
      assigned = true;
      return route.fulfill({ json: envelope({ route: { id: routeId,
        driverId, vehicleId, status: 'assigned', workflowStatus: 'ready_for_dispatch',
        updatedAt: after }, supportSession: meta }) });
    }
    throw new Error(`Unexpected scoped path: ${path}`);
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate route assignment ticket');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Routing & Dispatch').click();
  await section.getByRole('button', { name: `Review route ${routeId.slice(0, 8)}` }).click();
  const action = section.getByRole('button', { name: 'Assign initial driver' });
  await expect(action).toBeVisible();
  await action.click();
  const dialog = page.getByRole('dialog', { name: 'Assign initial route driver?' });
  await expect(dialog).toContainText('does not dispatch');
  await page.screenshot({ path: testInfo.outputPath('staff-driver-assignment-dialog-desktop.png') });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-driver-assignment-dialog-tablet.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-driver-assignment-dialog-mobile.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('staff-driver-assignment-dialog-dark-mobile.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(patchCalls).toBe(0);
  await action.focus();
  await page.keyboard.press('Enter');
  await dialog.getByRole('combobox', { name: 'Driver' }).click();
  await page.getByRole('option', { name: /Alex Driver/ }).click();
  await dialog.getByRole('button', { name: 'Confirm assignment' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(section.getByRole('status')).toContainText('assigned and verified');
  await expect(section.getByRole('region', { name: 'Support route detail' }))
    .toContainText(`Driver: ${driverId.slice(0, 8)}`);
  expect(patchCalls).toBe(1);
  expect(detailReads).toBe(2);
  await page.screenshot({ path: testInfo.outputPath('staff-driver-assignment-result-mobile.png') });
  expect(await page.evaluate(() => Object.values(sessionStorage).some((value) => String(value).includes(token)))).toBe(false);
  expect(selectErrors).toEqual([]);
});

async function openAssignment(page: Page, nextCursor: string | null = null) {
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  const meta = { id: sessionId, expiresAt };
  const updatedAt = new Date().toISOString();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: organization.name, slug: organization.slug, serviceTimezone: null },
      supportSession: meta,
    }) });
    if (path.endsWith('/routes')) return route.fulfill({ json: envelope({ routes: [{ id: routeId,
      status: 'planned', workflowStatus: 'planned', vehicleId, driverId: null, jobCount: 0,
      plannedStart: null, actualStart: null, updatedAt }], supportSession: meta, limit: 50,
      nextCursor: null }) });
    if (path.endsWith(`/routes/${routeId}`)) return route.fulfill({ json: envelope({
      route: { id: routeId, status: 'planned', workflowStatus: 'planned', vehicleId,
        driverId: null, jobCount: 0, plannedStart: null, actualStart: null,
        dispatchedAt: null, completedAt: null, updatedAt }, jobs: [], stops: [],
      stopLimit: 200, stopsTruncated: false, limit: 100,
      truncated: false, supportSession: meta,
    }) });
    if (path.endsWith('/drivers')) return route.fulfill({ json: envelope({
      drivers: [{ id: driverId, firstName: 'Alex', lastName: 'Driver',
        employmentStatus: 'active', status: 'off_duty', currentVehicleId: null,
        updatedAt }], supportSession: meta, limit: 50, nextCursor,
    }) });
    if (path.endsWith(`/routes/${routeId}/driver`)) return route.fulfill({ status: 409,
      json: { error: { code: 'CONFLICT', message: 'Route changed' } } });
    throw new Error(`Unexpected scoped path: ${path}`);
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate route assignment ticket');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Routing & Dispatch').click();
  await section.getByRole('button', { name: `Review route ${routeId.slice(0, 8)}` }).click();
  await section.getByRole('button', { name: 'Assign initial driver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Assign initial route driver?' });
  return { section, dialog, meta };
}

test('staff can exit while loading more drivers without assigning or reopening on a late response', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { dialog, meta } = await openAssignment(page, 'next-drivers');
  const methods: string[] = [];
  page.on('request', request => {
    if (['DELETE', 'PATCH'].includes(request.method())) methods.push(request.method());
  });
  await page.route(`**/api/staff/support-sessions/${sessionId}`, route => route.fulfill({
    json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }),
  }));
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/drivers?after=next-drivers', async route => {
    await held;
    await route.fulfill({ json: envelope({ drivers: [], limit: 50, nextCursor: null, supportSession: meta }) });
  });
  const pending = page.waitForRequest('**/drivers?after=next-drivers');
  await dialog.getByRole('button', { name: 'Load more drivers' }).click();
  await pending;
  const response = page.waitForResponse('**/drivers?after=next-drivers');
  try {
    await expect(dialog.getByText('Loading drivers…')).toBeVisible();
    await expect(dialog.getByText('Assigning…')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Confirm assignment' })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('pending-driver-page.png'), animations: 'disabled' });
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await dialog.getByRole('button', { name: 'End support session' }).press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => methods).toEqual(['DELETE']);
  } finally { release(); }
  await response;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(methods).toEqual(['DELETE']);
});

test('stale assignment never reports success and clears prior route data', async ({ page }) => {
  const { section, dialog } = await openAssignment(page);
  await dialog.getByRole('combobox', { name: 'Driver' }).click();
  await page.getByRole('option', { name: /Alex Driver/ }).click();
  await dialog.getByRole('button', { name: 'Confirm assignment' }).click();
  await expect(section.getByRole('alert')).toContainText('could not be confirmed');
  await expect(section.getByRole('status')).toHaveCount(0);
  await expect(section.getByRole('region', { name: 'Support route detail' })).toHaveCount(0);
  await expect(section.getByRole('region', { name: 'Recent support routes' })).toHaveCount(0);
});
