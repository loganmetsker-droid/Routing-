import { expect, test, type Page } from '@playwright/test';
import { workspaceFixture, workspaceArea } from './helpers/staff-workspace';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate local staff preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5192' });

const organizationId = '18d6184d-b43b-4d9d-8266-4e73766eb0b1';
const sessionId = '62d4ae3e-6273-4ea0-86f4-1a89fe517050';
const token = 'A'.repeat(43);
const expiresAt = () => new Date(Date.now() + 15 * 60_000).toISOString();
const envelope = (data: unknown) => ({ data, meta: {}, error: null });
const listEnvelope = (items: object[], metadata: object) => envelope({ ...metadata, items, total: items.length });
const organization = {
  id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet',
  serviceAccess: { status: 'active', version: 0, reason: null, changedAt: null, changedByUserId: null },
  billing: { state: 'unknown', source: 'not_refreshed', checkedAt: null },
};

for (const pending of ['grant', 'profile'] as const) {
  test(`leaving during a pending support ${pending} discards the grant without another fleet read`, async ({ page }) => {
    const expiry = expiresAt();
    let resume!: () => void;
    const pendingReply = new Promise<void>(resolve => { resume = resolve; });
    let starts = 0;
    let profiles = 0;
    const exits: string[] = [];
    const sessionPath = `**/api/staff/support-sessions/${sessionId}`;
    await page.route('**/api/staff/support-sessions', async route => {
      starts++;
      if (pending === 'grant') await pendingReply;
      await route.fulfill({ json: envelope({
        id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
        expiresAt: expiry, workspaceAccessEnabled: false,
      }) });
    });
    await page.route(sessionPath, async route => {
      exits.push(route.request().method());
      await route.fulfill({ json: envelope({
        id: sessionId, targetOrganizationId: organizationId, revokedAt: new Date().toISOString(),
      }) });
    });
    await page.route(`${sessionPath}/organizations/${organizationId}/profile`, async route => {
      profiles++;
      if (pending === 'profile') await pendingReply;
      await route.fulfill({ json: envelope({
        organization: { id: organizationId, name: 'Late private profile', serviceTimezone: 'UTC' },
        supportSession: { id: sessionId, expiresAt: expiry },
      }) });
    });
    try {
      await page.goto('/');
      await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
      const section = page.getByRole('region', { name: 'Scoped support session' });
      const reason = section.getByRole('textbox', { name: 'Support reason' });
      await reason.fill('Synthetic navigation review');
      const ticket = section.getByRole('textbox', { name: /Ticket reference/ });
      await ticket.fill('Synthetic ticket');
      const start = section.getByRole('button', { name: 'Start audited support session' });
      await start.press('Enter');
      await expect.poll(() => pending === 'grant' ? starts : profiles).toBe(1);
      // Model an existing page retained by history, not a new logged-in context.
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      if (pending === 'profile') await expect.poll(() => exits).toEqual(['DELETE']);
      resume();
      await expect.poll(() => exits).toEqual(['DELETE']);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(reason).toHaveValue('');
      await expect(ticket).toHaveValue('');
      await reason.fill('New documented request');
      await expect(start).toBeEnabled();
      await expect(page.getByRole('dialog', { name: 'Viewing Synthetic Fleet' })).toHaveCount(0);
      await expect(page.getByText('Late private profile')).toHaveCount(0);
      expect(profiles).toBe(pending === 'profile' ? 1 : 0);
      expect(starts).toBe(1);
      expect(exits).toEqual(['DELETE']);
    } finally {
      resume();
    }
  });
}

test('staff can end a support session while an operational read is pending', async ({ page }) => {
  const sessionExpiry = expiresAt();
  const supportSession = { id: sessionId, expiresAt: sessionExpiry };
  let releaseRead!: () => void;
  let releaseRevocation!: () => void;
  let readStarted!: () => void;
  const didStart = new Promise<void>(resolve => { readStarted = resolve; });
  const waitForExit = new Promise<void>(resolve => { releaseRead = resolve; });
  const waitForRevocation = new Promise<void>(resolve => { releaseRevocation = resolve; });
  let ended = false;
  await page.route('**/api/staff/support-sessions', route => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, async route => {
    expect(route.request().method()).toBe('DELETE');
    ended = true;
    await waitForRevocation;
    return route.fulfill({ json: envelope({
      id: sessionId, targetOrganizationId: organizationId, revokedAt: new Date().toISOString(),
    }) });
  });
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/profile`, route =>
    route.fulfill({ json: envelope({
      organization: { id: organizationId, name: organization.name, slug: organization.slug, serviceTimezone: 'UTC' },
      supportSession,
    }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/jobs`, async route => {
    readStarted();
    await waitForExit;
    await route.fulfill({ json: listEnvelope([{
      id: 'job-late', customerName: 'Late synthetic job', status: 'ready', priority: 'normal',
      timeWindowStart: null, timeWindowEnd: null, assignedRouteId: null, revision: 1,
      updatedAt: new Date().toISOString(),
    }], { supportSession, limit: 50, nextCursor: null }) });
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
    const access = page.getByRole('region', { name: 'Scoped support session' });
    await access.getByRole('textbox', { name: 'Support reason' }).fill('Investigate a synthetic support request');
    await access.getByRole('button', { name: 'Start audited support session' }).click();
    const session = page.getByRole('dialog', { name: 'Viewing Synthetic Fleet' });
    await workspaceArea(session, 'Jobs').click();
    await didStart;
    const exit = session.getByRole('button', { name: 'End support session' });
    await expect(exit).toBeEnabled();
    await exit.press('Enter');
    await expect(session).toHaveCount(0);
    await expect.poll(() => ended).toBe(true);
    const late = page.waitForResponse(response => response.url().endsWith('/jobs'));
    releaseRead();
    await late;
    await expect(page.getByText('Late synthetic job')).toHaveCount(0);
    await expect(access.getByRole('button', { name: 'Ending support session…', exact: true })).toBeDisabled();
    releaseRevocation();
    await expect(access.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  } finally {
    releaseRead();
    releaseRevocation();
  }
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
  await page.route('**/api/staff/organizations', (route) => route.fulfill({ json: listEnvelope([organization], { nextCursor: null }) }));
  await page.route(`**/api/staff/organizations/${organizationId}`, (route) => route.fulfill({ json: envelope(organization) }));
});

test('keyboard-opened support session reads scoped results, exits, and leaves no capability in storage', async ({ page }, testInfo) => {
  let ended = false;
  const exitRequests: string[] = [];
  const readHeaders: string[] = [];
  const customerApiRequests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && !path.startsWith('/api/staff/') && !path.startsWith('/api/auth/')) {
      customerApiRequests.push(path);
    }
  });
  const sessionExpiry = expiresAt();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) => {
    const request = route.request();
    exitRequests.push(request.method());
    expect(request.headers()['x-trovan-support-capability']).toBeUndefined();
    if (request.method() === 'DELETE') {
      ended = true;
      return route.fulfill({ status: 503, json: { message: 'Synthetic response lost after revocation' } });
    }
    expect(ended).toBe(true);
    return route.fulfill({ json: envelope({
      id: sessionId, targetOrganizationId: organizationId, revokedAt: new Date().toISOString(),
    }) });
  });
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    readHeaders.push(route.request().headers()['x-trovan-support-capability'] || '');
    const meta = { id: sessionId, expiresAt: sessionExpiry };
    if (route.request().url().endsWith('/routes/route-12345678')) return route.fulfill({ json: listEnvelope(
      [{ id: 'job-1', customerName: 'Warehouse One', status: 'assigned', priority: 'normal',
        pickupAddress: 'Test depot', deliveryAddress: 'Test destination',
        timeWindowStart: null, timeWindowEnd: null, assignedRouteId: 'route-12345678',
        updatedAt: new Date().toISOString() }], {
      route: { id: 'route-12345678', status: 'assigned', workflowStatus: 'ready_for_dispatch',
        vehicleId: null, driverId: null, jobCount: 1, plannedStart: null, actualStart: null,
        dispatchedAt: null, completedAt: null, updatedAt: new Date().toISOString() },
      stops: [{ sequence: 1, jobId: 'job-1', status: 'ARRIVED', proofRequired: true,
        plannedArrival: null, actualArrival: new Date().toISOString(), actualDeparture: null }],
      stopLimit: 200, stopsTruncated: false,
      limit: 100, truncated: false, supportSession: meta,
    }) });
    if (route.request().url().endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet', serviceTimezone: 'America/Chicago' },
      supportSession: meta,
    }) });
    if (route.request().url().endsWith('/jobs')) return route.fulfill({ json: envelope({
      jobs: [{ id: 'job-1', customerName: 'Warehouse One', status: 'ready', priority: 'normal',
        timeWindowStart: null, timeWindowEnd: null, assignedRouteId: null, revision: 1, updatedAt: new Date().toISOString() }],
      supportSession: meta, limit: 50,
    }) });
    if (route.request().url().endsWith('/routes')) return route.fulfill({ json: envelope({
      routes: [{ id: 'route-12345678', status: 'assigned', workflowStatus: 'ready_for_dispatch',
        vehicleId: null, driverId: null, jobCount: 2, plannedStart: null,
        actualStart: null, updatedAt: new Date().toISOString() }],
      supportSession: meta, limit: 50,
    }) });
    if (route.request().url().endsWith('/drivers')) return route.fulfill({ json: envelope({
      drivers: [{ id: 'driver-1', firstName: 'Alex', lastName: 'Driver',
        employmentStatus: 'active', status: 'off_duty', currentVehicleId: null,
        updatedAt: new Date().toISOString() }],
      supportSession: meta, limit: 50, nextCursor: null,
    }) });
    if (route.request().url().endsWith('/vehicles')) return route.fulfill({ json: envelope({
      vehicles: [{ id: 'vehicle-1', make: 'Synthetic', model: 'Van', year: 2026,
        vehicleType: 'van', status: 'available', updatedAt: new Date().toISOString() }],
      supportSession: meta, limit: 50, nextCursor: null,
    }) });
    return route.fulfill({ json: envelope({
      customers: [{ id: 'customer-1', name: 'Warehouse One', updatedAt: new Date().toISOString() }],
      supportSession: meta, limit: 50,
    }) });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await expect(section).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('staff-support-form-desktop.png'), fullPage: true });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Viewing Synthetic Fleet' })).toBeVisible();
  await expect(section.getByText('Viewing Synthetic Fleet')).toBeVisible();
  await expect(section.getByText('Expires', { exact: false })).toBeVisible();
  await workspaceArea(section, 'Routing & Dispatch').click();
  await expect(section.getByRole('region', { name: 'Recent support routes' }).getByText('Route route-12')).toBeVisible();
  await section.getByRole('button', { name: 'Review route route-12' }).click();
  await expect(section.getByRole('region', { name: 'Support route detail' }).getByText('Test destination', { exact: false })).toBeVisible();
  const stopStatus = section.getByRole('region', { name: 'Route stop status' });
  await expect(stopStatus).toContainText('Stop 1 · Warehouse One');
  await expect(stopStatus).toContainText('arrived');
  await stopStatus.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-route-status-desktop.png') });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await stopStatus.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-route-status-tablet.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await stopStatus.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-route-status-mobile.png') });
  await stopStatus.screenshot({ path: testInfo.outputPath('staff-route-status-mobile-detail.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await stopStatus.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-route-status-dark-mobile.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await workspaceArea(section, 'Jobs').click();
  await expect(section.getByRole('region', { name: 'Recent support jobs' }).getByText('Warehouse One')).toBeVisible();
  await workspaceArea(section, 'Customers').click();
  await expect(section.getByRole('region', { name: 'Recent support customers' }).getByText('Warehouse One')).toBeVisible();
  await workspaceArea(section, 'Drivers').focus();
  await page.keyboard.press('Enter');
  await expect(section.getByRole('region', { name: 'Support drivers' }).getByText('Alex Driver')).toBeVisible();
  await workspaceArea(section, 'Vehicles').click();
  await expect(section.getByRole('region', { name: 'Support vehicles' }).getByText('Synthetic Van')).toBeVisible();
  await expect(section.getByRole('region', { name: 'Support drivers' })).toHaveCount(0);
  await expect(workspaceArea(section, 'Vehicles')).toBeEnabled();
  await expect(workspaceArea(section, 'Vehicles')).toHaveCSS('background-color', 'rgb(32, 88, 59)');
  expect(readHeaders).toEqual([token, token, token, token, token, token, token]);
  expect(customerApiRequests).toEqual([]);
  expect(await page.evaluate(() => Object.values(localStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
  expect(await page.evaluate(() => Object.values(sessionStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('staff-support-read-desktop.png') });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: testInfo.outputPath('staff-support-read-tablet.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: testInfo.outputPath('staff-support-read-mobile.png') });
  await workspaceArea(section, 'Drivers').click();
  await expect(section.getByRole('region', { name: 'Support drivers' })).toContainText('Alex Driver');
  await expect(section.getByRole('region', { name: 'Support vehicles' })).toHaveCount(0);
  await page.route('**/vehicles', route => route.fulfill({ status: 503, json: { message: 'Roster unavailable' } }));
  await workspaceArea(section, 'Vehicles').click();
  await expect(section.getByRole('alert')).toBeVisible();
  await expect(section.getByRole('region', { name: /Support (vehicles|drivers)/ })).toHaveCount(0);
  await section.getByRole('button', { name: 'End support session' }).click();
  await expect(page.getByRole('dialog', { name: 'Viewing Synthetic Fleet' })).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeDisabled(); // A new reason is required.
  await expect.poll(() => exitRequests).toEqual(['DELETE', 'GET']);
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Synthetic new reason for a separate session');
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeEnabled();
  await expect(section.getByText(/server revocation could not be confirmed/i)).toHaveCount(0);
  await expect(section.getByRole('region', { name: 'Recent support routes' })).toHaveCount(0);
  await expect(section.getByRole('region', { name: 'Support route detail' })).toHaveCount(0);
  await expect(section.getByRole('region', { name: 'Support drivers' })).toHaveCount(0);
  await expect(section.getByRole('region', { name: 'Support vehicles' })).toHaveCount(0);
  expect(ended).toBe(true);
});

test('operational overview uses only audited support reads, withholds partial results, and clears on exit', async ({ page }, testInfo) => {
  const sessionExpiry = expiresAt();
  const supportReads: string[] = [];
  const customerApiRequests: string[] = [];
  let failExceptions = true;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && !path.startsWith('/api/staff/') && !path.startsWith('/api/auth/')) {
      customerApiRequests.push(path);
    }
  });
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
    supportReads.push(path);
    const supportSession = { id: sessionId, expiresAt: sessionExpiry };
    if (path.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet', serviceTimezone: 'America/Chicago' },
      supportSession,
    }) });
    if (path.endsWith('/routes')) return route.fulfill({ json: envelope({
      routes: [
        { id: 'route-1', status: 'planned', workflowStatus: 'planned', jobCount: 2, updatedAt: new Date().toISOString() },
        { id: 'route-2', status: 'assigned', workflowStatus: 'ready_for_dispatch', jobCount: 1, updatedAt: new Date().toISOString() },
      ], limit: 50, nextCursor: null, supportSession,
    }) });
    if (path.endsWith('/jobs')) return route.fulfill({ json: envelope({
      jobs: [{ id: 'job-1', customerName: 'Warehouse One', status: 'pending', priority: 'normal',
        timeWindowStart: null, timeWindowEnd: null, assignedRouteId: null, revision: 1,
        updatedAt: new Date().toISOString() }], limit: 50, nextCursor: null, supportSession,
    }) });
    if (path.endsWith('/exceptions')) {
      if (failExceptions) {
        failExceptions = false;
        return route.fulfill({ status: 503, json: { error: { message: 'Support snapshot unavailable' } } });
      }
      return route.fulfill({ json: envelope({
        exceptions: [{ id: 'exception-1', routeId: 'route-1', code: 'STOP_FAILED', status: 'OPEN',
          revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
        limit: 50, nextCursor: null, supportSession,
      }) });
    }
    return route.abort();
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate customer operations ticket');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  const overview = section.getByRole('region', { name: 'Support operational overview' });
  await expect(overview.getByText('No snapshot loaded')).toBeVisible();
  await overview.getByRole('button', { name: 'Load operational snapshot' }).focus();
  await page.keyboard.press('Enter');
  await expect(section.getByRole('alert')).toContainText('Operational snapshot could not be loaded. No partial figures are shown.');
  await expect(overview.getByRole('region', { name: 'Recent routes shown' })).toHaveCount(0);
  await overview.getByRole('button', { name: 'Load operational snapshot' }).click();
  await expect(overview.getByRole('region', { name: 'Recent routes shown' })).toContainText('2');
  await expect(overview.getByRole('region', { name: 'Recent jobs shown' })).toContainText('1');
  await expect(overview.getByRole('region', { name: 'Unresolved exceptions shown' })).toContainText('1');
  await expect(overview).toContainText('first-page snapshot, not company totals');
  expect(supportReads.filter((path) => path.endsWith('/routes'))).toHaveLength(2);
  expect(supportReads.filter((path) => path.endsWith('/jobs'))).toHaveLength(2);
  expect(supportReads.filter((path) => path.endsWith('/exceptions'))).toHaveLength(2);
  expect(customerApiRequests).toEqual([]);
  await expect(page.locator('.MuiDialog-container').first()).toHaveCSS('opacity', '1');
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: testInfo.outputPath('staff-support-overview-desktop.png') });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await overview.getByRole('region', { name: 'Recent routes shown' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-support-overview-tablet.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await overview.getByRole('region', { name: 'Recent routes shown' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-support-overview-mobile.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('staff-support-overview-dark-preference.png') });
  await page.keyboard.press('Escape');
  await expect(overview).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
});

test('support activity is paginated, keyboard accessible, and hides audit payloads', async ({ page }, testInfo) => {
  const sessionExpiry = expiresAt();
  const cursor = 'eyJpZCI6ImFjdGl2aXR5LW9sZGVyIn0';
  const activityRequests: string[] = [];
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const url = new URL(route.request().url());
    const supportSession = { id: sessionId, expiresAt: sessionExpiry };
    if (url.pathname.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession,
    }) });
    activityRequests.push(`${url.pathname}${url.search}`);
    expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
    const createdAt = new Date().toISOString();
    return route.fulfill({ json: envelope({
      activity: url.searchParams.has('after') ? [{ id: 'log-older', actorId: 'staff-1',
        action: 'support_session.start', entityType: 'staff_support_session',
        entityId: sessionId, createdAt }] : [{ id: 'log-newer', actorId: 'staff-1',
        action: 'support_customer.rename', entityType: 'customer',
        entityId: 'customer-1', createdAt }],
      limit: 50, nextCursor: url.searchParams.has('after') ? null : cursor, supportSession,
    }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate customer name correction');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await section.getByRole('button', { name: 'Session activity' }).focus();
  await page.keyboard.press('Enter');
  const list = section.getByRole('region', { name: 'Support session activity' });
  await expect(list.getByText('Customer name corrected')).toBeVisible();
  await list.getByRole('button', { name: 'Load more activity' }).focus();
  await page.keyboard.press('Enter');
  await expect(list.getByText('Support session started')).toBeVisible();
  await expect(list.getByRole('button', { name: 'Load more activity' })).toHaveCount(0);
  await expect(page.getByText('not-for-support-summary')).toHaveCount(0);
  expect(activityRequests).toContain(`/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/activity?after=${cursor}`);
  await expect(page.locator('.MuiDialog-container').first()).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('staff-support-activity-desktop.png') });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: testInfo.outputPath('staff-support-activity-tablet.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: testInfo.outputPath('staff-support-activity-mobile.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('staff-support-activity-dark-preference.png') });
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  expect(await page.evaluate(() => Object.values(sessionStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
});

test('staff exception view pages by keyboard, withholds free text, and clears on exit', async ({ page }, testInfo) => {
  const sessionExpiry = expiresAt();
  const cursor = 'eyJwYWdlIjoiZXhjZXB0aW9ucyJ9';
  const requests: string[] = [];
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const url = new URL(route.request().url());
    expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
    requests.push(`${url.pathname}${url.search}`);
    const supportSession = { id: sessionId, expiresAt: sessionExpiry };
    if (url.pathname.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet', serviceTimezone: null },
      supportSession,
    }) });
    const now = new Date().toISOString();
    const first = { id: 'exception-1', routeId: 'route-12345678', code: 'STOP_FAILED',
      status: 'OPEN', revision: 1, createdAt: now, updatedAt: now };
    return route.fulfill({ json: envelope({ exceptions: url.searchParams.get('after') === cursor
      ? [first, { id: 'exception-2', routeId: null, code: 'OTHER', status: 'ACKNOWLEDGED', revision: 1,
        createdAt: now, updatedAt: now }] : [first],
    supportSession, limit: 50, nextCursor: url.searchParams.get('after') === cursor ? null : cursor }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate route exception ticket');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Exceptions').click();
  const list = section.getByRole('region', { name: 'Unresolved support exceptions' });
  await expect(list.getByText('Stop failed')).toBeVisible();
  await expect(list.getByText('Route route-12', { exact: false })).toBeVisible();
  await list.getByRole('button', { name: 'Load more exceptions' }).focus();
  await page.keyboard.press('Enter');
  await expect(list.getByText('Other route exception')).toBeVisible();
  await expect(list.getByText('Stop failed')).toHaveCount(1);
  await expect(list.getByText('Acknowledged')).toBeVisible();
  await expect(page.getByText('PRIVATE ACCESS INSTRUCTIONS')).toHaveCount(0);
  await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('staff-support-exceptions-desktop.png') });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: testInfo.outputPath('staff-support-exceptions-tablet.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: testInfo.outputPath('staff-support-exceptions-mobile.png') });
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  expect(requests).toContain(`/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/exceptions?after=${cursor}`);
  expect(await page.evaluate(() => Object.values(sessionStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
});

test('Escape exits the scoped workspace and discards previously visible customer data', async ({ page }) => {
  let ended = false;
  const sessionExpiry = expiresAt();
  const otherOrganizationId = '73ff8db0-1f98-46f7-a8c1-42b883e31f5f';
  const otherOrganization = { ...organization, id: otherOrganizationId, name: 'Other Fleet', slug: 'other-fleet' };
  await page.route('**/api/staff/organizations', (route) => route.fulfill({ json: envelope({
    organizations: [organization, otherOrganization], nextCursor: null,
  }) }));
  await page.route(`**/api/staff/organizations/${otherOrganizationId}`,
    (route) => route.fulfill({ json: envelope(otherOrganization) }));
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) => {
    ended = true;
    return route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) });
  });
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const supportSession = { id: sessionId, expiresAt: sessionExpiry };
    return route.fulfill({ json: envelope(route.request().url().endsWith('/profile')
      ? { organization: { id: organizationId, name: 'Synthetic Fleet', slug: 'synthetic-fleet', serviceTimezone: null }, supportSession }
      : { customers: [{ id: 'customer-1', name: 'Private customer', updatedAt: new Date().toISOString() }],
        supportSession, limit: 50, nextCursor: null }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate a scoped customer record');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Customers').click();
  await expect(section.getByText('Private customer')).toBeVisible();
  await expect(workspaceArea(section, 'Customers')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Viewing Synthetic Fleet' })).toHaveCount(0);
  await expect(page.getByText('Private customer')).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  expect(ended).toBe(true);
  await page.getByRole('button', { name: 'All organizations' }).click();
  await page.getByRole('button', { name: /Other Fleet/ }).click();
  await expect(page.getByRole('heading', { name: 'Other Fleet' })).toBeVisible();
  await expect(page.getByText('Private customer')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Scoped support session' })
    .getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  expect(await page.evaluate(() => Object.values(sessionStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
});

test('staff can traverse later job pages by keyboard without duplicate or cross-target rows', async ({ page }, testInfo) => {
  const sessionExpiry = expiresAt();
  const cursor = 'eyJwYWdlIjoiYWZ0ZXItZmlyc3QifQ';
  const requests: string[] = [];
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const url = new URL(route.request().url());
    requests.push(`${url.pathname}${url.search}`);
    const meta = { id: sessionId, expiresAt: sessionExpiry };
    if (url.pathname.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: meta,
    }) });
    if (url.searchParams.get('after') === cursor) return route.fulfill({ json: envelope({
      jobs: [{ id: 'job-1', customerName: 'First job', status: 'pending', priority: 'normal',
        timeWindowStart: null, timeWindowEnd: null, assignedRouteId: null, revision: 1,
        updatedAt: new Date().toISOString() },
      { id: 'job-2', customerName: 'Older job', status: 'pending', priority: 'normal',
        timeWindowStart: null, timeWindowEnd: null, assignedRouteId: null, revision: 1,
        updatedAt: new Date().toISOString() }], supportSession: meta, limit: 50, nextCursor: null,
    }) });
    return route.fulfill({ json: envelope({
      jobs: [{ id: 'job-1', customerName: 'First job', status: 'pending', priority: 'normal',
        timeWindowStart: null, timeWindowEnd: null, assignedRouteId: null, revision: 1,
        updatedAt: new Date().toISOString() }], supportSession: meta, limit: 50, nextCursor: cursor,
    }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate older customer job');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Jobs').click();
  const list = section.getByRole('region', { name: 'Recent support jobs' });
  await expect(list.getByText('First job')).toHaveCount(1);
  await list.getByRole('button', { name: 'Load more jobs' }).focus();
  await page.keyboard.press('Enter');
  await expect(list.getByText('Older job')).toBeVisible();
  await expect(list.getByText('First job')).toHaveCount(1);
  await expect(list.getByRole('button', { name: 'Load more jobs' })).toHaveCount(0);
  expect(requests.some((url) => url.endsWith(`/jobs?after=${cursor}`))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-support-paginated-jobs-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await list.getByText('Older job').scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('staff-support-paginated-jobs-mobile.png') });
});

test('denied scoped read removes support controls and does not display data', async ({ page }) => {
  const sessionExpiry = expiresAt();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) => route.fulfill({ json: envelope({ id: sessionId }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/profile`,
    (route) => route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: { id: sessionId, expiresAt: sessionExpiry },
    }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/jobs`,
    (route) => route.fulfill({ status: 403, json: { message: 'Support capability has expired' } }));
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await expect(section.getByText('Viewing Synthetic Fleet')).toBeVisible();
  await workspaceArea(section, 'Jobs').click();
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  await expect(section.getByRole('region', { name: 'Recent support jobs' })).toHaveCount(0);
});

test('roster data disappears when a later scoped read is denied', async ({ page }) => {
  const sessionExpiry = expiresAt();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/profile`,
    (route) => route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: { id: sessionId, expiresAt: sessionExpiry },
    }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/drivers`,
    (route) => route.fulfill({ json: envelope({
      drivers: [{ id: 'driver-1', firstName: 'Alex', lastName: 'Driver',
        employmentStatus: 'active', status: 'off_duty', currentVehicleId: null,
        updatedAt: new Date().toISOString() }],
      supportSession: { id: sessionId, expiresAt: sessionExpiry }, limit: 50, nextCursor: null,
    }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/vehicles`,
    (route) => route.fulfill({ status: 403, json: { message: 'Support capability has expired' } }));
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate expired vehicle roster access');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Drivers').click();
  await expect(section.getByRole('region', { name: 'Support drivers' }).getByText('Alex Driver')).toBeVisible();
  await workspaceArea(section, 'Vehicles').click();
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
  await expect(section.getByRole('region', { name: 'Support drivers' })).toHaveCount(0);
  expect(await page.evaluate(() => Object.values(localStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
});

test('an idle support view closes when the server can no longer authorize it', async ({ page }) => {
  await page.clock.install();
  const sessionExpiry = expiresAt();
  const meta = { id: sessionId, expiresAt: sessionExpiry };
  let checks = 0;
  let ended = false;
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}?availabilityFor=${organizationId}`, (route) => {
    expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
    checks += 1;
    return checks === 1 ? route.fulfill({ json: envelope({ supportSession: meta }) })
      : route.fulfill({ status: 403 });
  });
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) => {
    ended = route.request().method() === 'DELETE';
    return route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) });
  });
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/*`, (route) =>
    route.request().url().endsWith('/profile') ? route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet' }, supportSession: meta,
    }) }) : route.fulfill({ json: envelope({ drivers: [{ id: 'driver-a',
      firstName: 'Sensitive synthetic', lastName: 'Driver', employmentStatus: 'active',
      status: 'available', currentVehicleId: null, updatedAt: new Date().toISOString(),
    }], limit: 50, supportSession: meta }) }));
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Drivers').click();
  await expect(section.getByText('Sensitive synthetic Driver')).toBeVisible();
  await page.clock.fastForward(21_000);
  await expect.poll(() => checks).toBe(1);
  await expect(section.getByText('Sensitive synthetic Driver')).toBeVisible();
  await page.clock.fastForward(21_000);
  await expect(section.getByRole('alert')).toContainText('Support access could not be confirmed');
  await expect(section.getByText('Sensitive synthetic Driver')).toHaveCount(0);
  await expect.poll(() => ended).toBe(true);
  await page.reload();
  await expect(page.getByText('Sensitive synthetic Driver')).toHaveCount(0);
  expect(await page.evaluate(() => Object.values(sessionStorage).concat(Object.values(localStorage)).join(' '))
    .then((value) => value.includes(token))).toBe(false);
});

async function openExpiringRoutes(page: Page, shortened = false) {
  const issued = Date.now();
  await page.clock.install({ time: new Date(issued - 60_000) });
  const sessionExpiry = new Date(issued + 3_000).toISOString();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: shortened ? new Date(issued + 900_000).toISOString() : sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/*`, (route) => {
    const meta = { id: sessionId, expiresAt: sessionExpiry };
    if (route.request().url().endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: meta,
    }) });
    return route.fulfill({ json: envelope({ routes: [{ id: 'route-expiring', status: 'planned',
      workflowStatus: 'planned', jobCount: 1, updatedAt: new Date().toISOString() }],
    supportSession: meta, limit: 50 }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await page.clock.pauseAt(new Date(issued));
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Routing & Dispatch').click();
  await expect(section.getByRole('region', { name: 'Recent support routes' })).toBeVisible();
  return { section, issued };
}

test('reloading an open workspace requires a new documented session and does not reread routes', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/staff/support-sessions' || path.endsWith('/routes')) requests.push(request.method());
  });
  const { section } = await openExpiringRoutes(page, true);
  expect(requests).toEqual(['POST', 'GET']);
  expect(page.url()).not.toContain(token);
  await page.reload();
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  await expect(section.getByRole('textbox', { name: 'Support reason' })).toHaveValue('');
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeDisabled();
  await expect(page.getByRole('region', { name: 'Recent support routes' })).toHaveCount(0);
  expect(requests).toEqual(['POST', 'GET']);
});

test('support route results disappear when the session expires', async ({ page }) => {
  const { section } = await openExpiringRoutes(page);
  await page.clock.runFor(2_999);
  await expect(section.getByRole('region', { name: 'Recent support routes' })).toBeVisible();
  await page.clock.runFor(1);
  await expect(section.getByRole('region', { name: 'Recent support routes' })).toHaveCount(0, { timeout: 6_000 });
  await expect(section.getByText('The support session expired.')).toBeVisible();
});

test('a shorter scoped expiry clears routes before the original session deadline', async ({ page }) => {
  const { section } = await openExpiringRoutes(page, true);
  await page.clock.runFor(3_000);
  await expect(section.getByRole('region', { name: 'Recent support routes' })).toHaveCount(0);
  await expect(section.getByText('The support session expired.')).toBeVisible();
});

test('resuming an expired Staff tab clears routes without waiting for suspended timers', async ({ page }) => {
  const { section, issued } = await openExpiringRoutes(page);
  await page.clock.setSystemTime(new Date(issued + 4_000));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(section.getByRole('region', { name: 'Recent support routes' })).toHaveCount(0);
  await expect(section.getByText('The support session expired.')).toBeVisible();
});

test('operational snapshot disappears when the support capability expires', async ({ page }) => {
  const issued = Date.now();
  await page.clock.install({ time: new Date(issued - 60_000) });
  const sessionExpiry = new Date(issued + 5_000).toISOString();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, (route) =>
    route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    const supportSession = { id: sessionId, expiresAt: sessionExpiry };
    if (path.endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession,
    }) });
    if (path.endsWith('/routes')) return route.fulfill({ json: envelope({ routes: [{
      id: 'route-expiring', status: 'planned', workflowStatus: 'planned', jobCount: 1,
      updatedAt: new Date().toISOString(),
    }], supportSession, limit: 50, nextCursor: null }) });
    if (path.endsWith('/jobs')) return route.fulfill({ json: envelope({
      jobs: [], supportSession, limit: 50, nextCursor: null,
    }) });
    return route.fulfill({ json: envelope({
      exceptions: [], supportSession, limit: 50, nextCursor: null,
    }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate an expiring operational snapshot');
  await page.clock.pauseAt(new Date(issued));
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  const overview = section.getByRole('region', { name: 'Support operational overview' });
  await overview.getByRole('button', { name: 'Load operational snapshot' }).click();
  await expect(overview.getByRole('region', { name: 'Recent routes shown' })).toContainText('1');
  await page.clock.runFor(4_999);
  await expect(overview).toBeVisible();
  await page.clock.runFor(1);
  await expect(overview).toHaveCount(0, { timeout: 9_000 });
  await expect(section.getByText('The support session expired.')).toBeVisible();
  await expect(section.getByRole('button', { name: 'Start audited support session' })).toBeVisible();
});

test('staff confirms a customer-name correction and sees fresh readback', async ({ page }, testInfo) => {
  const sessionExpiry = expiresAt();
  let customerName = 'Original name';
  let patches = 0;
  let patchHeaders: Record<string, string> | null = null;
  let patchBody: unknown = null;
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, async (route) => {
    const meta = { id: sessionId, expiresAt: sessionExpiry };
    if (route.request().url().endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: meta,
    }) });
    if (route.request().method() === 'PATCH') {
      patchHeaders = route.request().headers();
      patchBody = route.request().postDataJSON();
      patches += 1;
      customerName = 'Corrected name';
      return route.fulfill({ json: envelope({ customer: { id: 'customer-1', name: customerName,
        updatedAt: new Date().toISOString() }, supportSession: meta }) });
    }
    return route.fulfill({ json: envelope({ customers: [{ id: 'customer-1', name: customerName,
      updatedAt: new Date().toISOString() }], supportSession: meta, limit: 50 }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Customers').click();
  await section.getByRole('button', { name: 'Correct name' }).click();
  const dialog = page.getByRole('dialog', { name: 'Correct customer name?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Customer name' }).fill('Corrected name');
  await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('staff-support-correction-dialog-desktop.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(patches).toBe(0);
  await section.getByRole('button', { name: 'Correct name' }).click();
  await dialog.getByRole('textbox', { name: 'Customer name' }).fill('Corrected name');
  await dialog.getByRole('button', { name: 'Save correction' }).click();
  await expect(section.getByRole('status')).toContainText('saved and verified');
  await expect(section.getByRole('region', { name: 'Recent support customers' }).getByText('Corrected name')).toBeVisible();
  expect(patches).toBe(1);
  expect(patchHeaders?.['x-trovan-support-capability']).toBe(token);
  expect(patchBody).toEqual({ expectedName: 'Original name', name: 'Corrected name' });
  expect(await page.evaluate(() => Object.values(localStorage).some((value) => String(value).includes('A'.repeat(43))))).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-support-correction-mobile.png') });
});

test('an unconfirmed name correction clears the stale customer result and shows an error', async ({ page }) => {
  const sessionExpiry = expiresAt();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const meta = { id: sessionId, expiresAt: sessionExpiry };
    if (route.request().url().endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: meta,
    }) });
    if (route.request().method() === 'PATCH') return route.fulfill({ json: envelope({
      customer: { id: 'customer-1', name: 'Corrected name' }, supportSession: meta,
    }) });
    return route.fulfill({ json: envelope({ customers: [{ id: 'customer-1', name: 'Original name',
      updatedAt: new Date().toISOString() }], supportSession: meta, limit: 50 }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Customers').click();
  await section.getByRole('button', { name: 'Correct name' }).click();
  const dialog = page.getByRole('dialog', { name: 'Correct customer name?' });
  await dialog.getByRole('textbox', { name: 'Customer name' }).fill('Corrected name');
  await dialog.getByRole('button', { name: 'Save correction' }).click();
  await expect(section.getByRole('alert')).toContainText('could not be confirmed');
  await expect(section.getByRole('region', { name: 'Recent support customers' })).toHaveCount(0);
  await expect(section.getByRole('status')).toHaveCount(0);
});

test('staff confirms an unstarted job label correction and sees fresh revision readback', async ({ page }, testInfo) => {
  const sessionExpiry = expiresAt();
  let label = 'Original job label';
  let revision = 2;
  let patches = 0;
  let reads = 0;
  let revocations = 0;
  let patchBody: unknown = null;
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}`, route => {
    expect(route.request().method()).toBe('DELETE');
    revocations += 1;
    return route.fulfill({ json: envelope({ id: sessionId, revokedAt: new Date().toISOString() }) });
  });
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const meta = { id: sessionId, expiresAt: sessionExpiry };
    if (route.request().url().endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: meta,
    }) });
    if (route.request().method() === 'PATCH') {
      patchBody = route.request().postDataJSON();
      patches += 1;
      label = 'Corrected job label';
      revision += 1;
      return route.fulfill({ json: envelope({ job: { id: 'job-1', customerName: label,
        status: 'pending', revision, updatedAt: new Date().toISOString() }, supportSession: meta }) });
    }
    if (route.request().url().endsWith('/activity')) {
      expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
      const activity = patches === 1 ? [{
        id: 'synthetic-audit-1', actorId: 'staff-fixture', action: 'support_job.correct_customer_name',
        entityType: 'job', entityId: 'job-1', createdAt: new Date().toISOString(),
      }] : [];
      return route.fulfill({ json: envelope({ activity, limit: 50, nextCursor: null, supportSession: meta }) });
    }
    reads += 1;
    return route.fulfill({ json: envelope({ jobs: [{ id: 'job-1', customerName: label,
      status: 'pending', priority: 'normal', timeWindowStart: null, timeWindowEnd: null,
      assignedRouteId: null, revision, updatedAt: new Date().toISOString() }],
    supportSession: meta, limit: 50 }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  if (workspaceFixture) await section.getByRole('textbox', { name: 'Ticket reference (optional)' }).fill('SYNTH-5432');
  await section.getByRole('button', { name: 'Start audited support session' }).press('Enter');
  if (workspaceFixture) {
    const workspace = page.getByRole('dialog', { name: 'Viewing Synthetic Fleet' });
    await expect(workspace.getByText('Staff workspace · synthetic fixture')).toBeVisible();
    await expect(workspace.getByText('Ticket SYNTH-5432 · Reason: Investigate ticket 5432')).toBeVisible();
    await expect(workspace.getByText(/Expires .* exits automatically/)).toBeVisible();
    const nav = workspace.getByRole('navigation', { name: 'Staff workspace areas' });
    await expect(nav.getByRole('button')).toHaveText([
      'Overview', 'Jobs', 'Customers', 'Routing & Dispatch', 'Exceptions', 'Drivers', 'Vehicles', 'Session activity',
    ]);
    await expect(workspace.getByRole('region', { name: 'Allowed audited actions' })).toContainText('Five audited actions');
    await expect(workspace.getByRole('button', { name: /suspend|billing|impersonate|archive|publish|refund/i })).toHaveCount(0);
    await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
    await page.screenshot({ path: testInfo.outputPath('staff-workspace-desktop.png') });
    await nav.getByRole('button', { name: 'Jobs', exact: true }).press('Enter');
    await expect(nav.getByRole('button', { name: 'Jobs', exact: true })).toHaveAttribute('aria-current', 'page');
  } else {
    await workspaceArea(section, 'Jobs').click();
  }
  await section.getByRole('button', { name: 'Correct job label' }).click();
  const dialog = page.getByRole('dialog', { name: 'Correct unstarted job label?' });
  await dialog.getByRole('textbox', { name: 'Job customer label' }).fill('Corrected job label');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(patches).toBe(0);
  await section.getByRole('button', { name: 'Correct job label' }).click();
  await dialog.getByRole('textbox', { name: 'Job customer label' }).fill('Corrected job label');
  await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('staff-support-job-dialog-desktop.png') });
  await dialog.getByRole('button', { name: 'Save job correction' }).click();
  await expect(section.getByRole('status')).toContainText('saved and verified');
  await expect(section.getByRole('region', { name: 'Recent support jobs' })
    .getByText('Corrected job label')).toBeVisible();
  expect(patches).toBe(1);
  expect(reads).toBe(2);
  expect(patchBody).toEqual({ expectedRevision: 2, expectedCustomerName: 'Original job label',
    customerName: 'Corrected job label' });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-support-job-mobile.png') });
  if (workspaceFixture) {
    const workspace = page.getByRole('dialog', { name: 'Viewing Synthetic Fleet' });
    expect(await workspace.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(workspace.getByText('Corrected job label')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('staff-workspace-tablet-dark-preference.png') });
    await workspace.getByRole('button', { name: 'Session activity' }).press('Enter');
    await expect(workspace.getByRole('region', { name: 'Support session activity' })
      .getByText('Job label corrected')).toBeVisible();
    await workspace.getByRole('button', { name: 'End support session' }).press('Enter');
    await expect(workspace).toHaveCount(0);
    await expect.poll(() => revocations).toBe(1);
    await expect(page.getByText('Corrected job label')).toHaveCount(0);
  }
});

test('unconfirmed job correction clears the stale job result', async ({ page }) => {
  const sessionExpiry = expiresAt();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/**`, (route) => {
    const meta = { id: sessionId, expiresAt: sessionExpiry };
    if (route.request().url().endsWith('/profile')) return route.fulfill({ json: envelope({
      organization: { id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
      supportSession: meta,
    }) });
    if (route.request().method() === 'PATCH') return route.fulfill({ json: envelope({
      job: { id: 'job-1', customerName: 'Corrected job label', status: 'pending', revision: 3,
        updatedAt: new Date().toISOString() }, supportSession: meta,
    }) });
    return route.fulfill({ json: envelope({ jobs: [{ id: 'job-1', customerName: 'Original job label',
      status: 'pending', priority: 'normal', timeWindowStart: null, timeWindowEnd: null,
      assignedRouteId: null, revision: 2, updatedAt: new Date().toISOString() }],
    supportSession: meta, limit: 50 }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Jobs').click();
  await section.getByRole('button', { name: 'Correct job label' }).click();
  const dialog = page.getByRole('dialog', { name: 'Correct unstarted job label?' });
  await dialog.getByRole('textbox', { name: 'Job customer label' }).fill('Corrected job label');
  await dialog.getByRole('button', { name: 'Save job correction' }).click();
  await expect(section.getByRole('alert')).toContainText('could not be confirmed');
  await expect(section.getByRole('region', { name: 'Recent support jobs' })).toHaveCount(0);
  await expect(section.getByRole('status')).toHaveCount(0);
});

test('staff confirms a contact correction with fresh readback and keyboard cancel', async ({ page }, testInfo) => {
  const sessionExpiry = expiresAt();
  let email = 'before@example.test';
  let phone: string | null = '555-0101';
  let patches = 0;
  let reads = 0;
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/profile`,
    (route) => route.fulfill({ json: envelope({ organization: {
      id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
    supportSession: { id: sessionId, expiresAt: sessionExpiry } }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/customers`,
    (route) => route.fulfill({ json: envelope({ customers: [{ id: 'customer-1',
      name: 'Warehouse One', updatedAt: new Date().toISOString() }],
    supportSession: { id: sessionId, expiresAt: sessionExpiry }, limit: 50 }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/customers/customer-1/contact`,
    (route) => {
      if (route.request().method() === 'PATCH') {
        patches += 1;
        expect(route.request().headers()['x-trovan-support-capability']).toBe(token);
        expect(route.request().postDataJSON()).toEqual({ expectedEmail: 'before@example.test',
          expectedPhone: '555-0101', email: 'after@example.test', phone: null });
        email = 'after@example.test';
        phone = null;
      } else reads += 1;
      return route.fulfill({ json: envelope({ customer: { id: 'customer-1', name: 'Warehouse One',
        email, phone, updatedAt: new Date().toISOString() },
      supportSession: { id: sessionId, expiresAt: sessionExpiry } }) });
    });
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Customers').click();
  await section.getByRole('button', { name: 'Correct contact' }).click();
  const dialog = page.getByRole('dialog', { name: 'Correct customer contact?' });
  await expect(dialog.getByRole('textbox', { name: 'Contact email' })).toHaveValue('before@example.test');
  await expect(dialog).toBeVisible();
  await expect(page.locator('.MuiDialog-container').last()).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('staff-contact-dialog-desktop.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(patches).toBe(0);
  await section.getByRole('button', { name: 'Correct contact' }).click();
  await dialog.getByRole('textbox', { name: 'Contact email' }).fill('after@example.test');
  await dialog.getByRole('textbox', { name: 'Contact phone' }).fill('');
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.waitForTimeout(250);
  await page.screenshot({ path: testInfo.outputPath('staff-contact-dialog-tablet.png') });
  await dialog.getByRole('button', { name: 'Save contact correction' }).click();
  await expect(section.getByRole('status')).toContainText('saved and verified');
  expect(reads).toBe(3);
  expect(patches).toBe(1);
  expect(await page.evaluate(() => Object.values(localStorage).some((value) =>
    String(value).includes('A'.repeat(43))))).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-contact-result-mobile.png') });
});

test('contact correction without matching fresh readback never claims success', async ({ page }) => {
  const sessionExpiry = expiresAt();
  await page.route('**/api/staff/support-sessions', (route) => route.fulfill({ json: envelope({
    id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
    expiresAt: sessionExpiry, workspaceAccessEnabled: false,
  }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/profile`,
    (route) => route.fulfill({ json: envelope({ organization: {
      id: organizationId, name: 'Synthetic Fleet', serviceTimezone: 'America/Chicago' },
    supportSession: { id: sessionId, expiresAt: sessionExpiry } }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/customers`,
    (route) => route.fulfill({ json: envelope({ customers: [{ id: 'customer-1',
      name: 'Warehouse One', updatedAt: new Date().toISOString() }],
    supportSession: { id: sessionId, expiresAt: sessionExpiry }, limit: 50 }) }));
  await page.route(`**/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/customers/customer-1/contact`,
    (route) => route.fulfill({ json: envelope({ customer: { id: 'customer-1', name: 'Warehouse One',
      email: route.request().method() === 'PATCH' ? 'after@example.test' : 'before@example.test',
      phone: '555-0101', updatedAt: new Date().toISOString() },
    supportSession: { id: sessionId, expiresAt: sessionExpiry } }) }));
  await page.goto('/');
  await page.getByRole('button', { name: /Synthetic Fleet/ }).click();
  const section = page.getByRole('region', { name: 'Scoped support session' });
  await section.getByRole('textbox', { name: 'Support reason' }).fill('Investigate ticket 5432');
  await section.getByRole('button', { name: 'Start audited support session' }).click();
  await workspaceArea(section, 'Customers').click();
  await section.getByRole('button', { name: 'Correct contact' }).click();
  const dialog = page.getByRole('dialog', { name: 'Correct customer contact?' });
  await dialog.getByRole('textbox', { name: 'Contact email' }).fill('after@example.test');
  await dialog.getByRole('button', { name: 'Save contact correction' }).click();
  await expect(section.getByRole('alert')).toContainText('could not be confirmed');
  await expect(section.getByRole('status')).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
});
