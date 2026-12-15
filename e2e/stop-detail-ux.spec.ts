import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

async function routeSession(page: Page, role: 'dispatcher' | 'driver' | 'viewer' = 'dispatcher') {
  await preparePreviewSession(page, { role, authToken: 'synthetic-stop-session' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
    id: 'operator', organizationId: 'fleet', role, roles: [role.toUpperCase()],
  } } }));
  await page.route('**/api/organizations/current', route => route.fulfill({ json: {
    organization: { id: 'fleet', serviceTimezone: 'America/Chicago' },
  } }));
  await page.route('**/api/vehicles', route => route.fulfill({ json: {
    vehicles: [{ id: 'van', licensePlate: 'TEST-12' }],
  } }));
  await page.route('**/api/route-runs/route-east-123/messages', route => route.fulfill({ json: { messages: [] } }));
}

const run = { id: 'route-east-123', vehicleId: 'van', driverId: 'test-driver', jobCount: 1,
  plannedStart: '2026-12-15T12:30:00Z', status: 'in_progress' };
const stop = { id: 'stop-1', jobId: 'job-first-42', stopSequence: 1, status: 'PENDING',
  plannedArrival: '2026-12-15T13:10:00.000Z', proofRequired: false,
  proofRequirements: { signature: 'not_required', bol: 'not_required', documents: 'not_required' } };
const path = '/route-runs/route-east-123?dataMode=live';

test('a dispatcher can start, arrive, record service and close only in sequence', async ({ page }) => {
  await routeSession(page);
  const routeRun = { ...run, status: 'assigned' };
  const current = { ...stop, actualArrival: '', actualDeparture: '' };
  const stopEvents: { id: string; eventType: string; routeRunStopId: string; happenedAt: string }[] = [];
  const requests: string[] = [];
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun, stops: [current], stopEvents, dispatchReadiness: { ready: true, blockers: [] },
  } }));
  for (const [endpoint, action] of [
    ['route-runs/route-east-123/start', 'start'],
    ['route-run-stops/stop-1/mark-arrived', 'arrive'],
    ['route-run-stops/stop-1/serviced', 'service'],
    ['route-runs/route-east-123/complete', 'close'],
  ]) {
    await page.route('**/api/' + endpoint, route => {
      requests.push(action);
      if (action === 'start') routeRun.status = 'in_progress';
      if (action === 'arrive') {
        current.status = 'ARRIVED';
        current.actualArrival = '2026-12-15T13:28:00.000Z';
      }
      if (action === 'service') {
        current.status = 'SERVICED';
        current.actualDeparture = '2026-12-15T13:32:00.000Z';
        stopEvents.push({ id: 'event-1', eventType: 'SERVICED', routeRunStopId: stop.id, happenedAt: current.actualDeparture });
      }
      if (action === 'close') routeRun.status = 'completed';
      return route.fulfill({ json: { ok: true } });
    });
  }
  await page.goto(path);
  const heading = page.getByRole('heading', { level: 1, name: 'Route east-123' });
  await expect(heading).toBeFocused();
  const card = page.getByTestId('route-run-stop-card-0');
  const arrive = card.getByRole('button', { name: 'Mark arrived' });
  const service = card.getByRole('button', { name: 'Mark serviced' });
  const start = page.getByTestId('route-run-start-button');
  const close = page.getByTestId('route-run-complete-button');
  await expect(arrive).toHaveCount(0);
  await expect(close).toHaveCount(0);
  await start.press('Enter');
  await expect(start).toHaveCount(0);
  await expect(service).toHaveCount(0);
  await arrive.press('Enter');
  await expect(arrive).toHaveCount(0);
  await expect(card).toContainText('7:28 AM');
  await expect(card).toContainText('18 min late');
  await expect(close).toHaveCount(0);
  await service.press('Enter');
  await expect(service).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Stop actions' })).toHaveCount(0);
  await close.press('Enter');
  await expect(page.getByTestId('route-run-status-chip')).toHaveText('Completed');
  await expect(card.getByRole('button', { name: 'Add proof' })).toHaveCount(0);
  expect(requests).toEqual(['start', 'arrive', 'service', 'close']);
});

for (const mode of ['light', 'dark']) {
  test(`the open stop comes first and missing proof blocks service · ${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeSession(page);
    await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
    await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
      routeRun: { ...run, jobCount: 2 }, stops: [
        { ...stop, status: 'RESCHEDULED', actualDeparture: '2026-12-15T13:12:00Z' },
        { ...stop, id: 'stop-2', jobId: 'job-second-43', stopSequence: 2, status: 'ARRIVED',
          actualArrival: '2026-12-15T13:28:00Z', proofRequired: true, proofRequirements: { ...stop.proofRequirements, signature: 'required' } },
      ],
    } }));
    await page.goto(path);
    const card = page.getByTestId('route-run-stop-card-1');
    await expect(page.getByTestId(/^route-run-stop-card-/).first()).toContainText('Stop 2 of 2');
    await expect(card).toContainText(/signature/i);
    await expect(card.getByRole('button', { name: 'Mark serviced' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Mark arrived' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Add proof' })).toBeInViewport();
    await expect(page.getByTestId('route-run-complete-button')).toHaveCount(0);
    await expect(page.getByTestId('route-run-start-button')).toHaveCount(0);
    await expect(page.getByTestId('route-run-stop-card-0').getByRole('button', { name: 'Stop actions' })).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelector('main')!.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('a driver waits for dispatch and sees the difference between a recorded stop and a closed route', async ({ page }) => {
  await routeSession(page, 'driver');
  const routeRun = { ...run, status: 'assigned' };
  const current = { ...stop };
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: { routeRun, stops: [current] } }));
  await page.goto('/driver' + path);
  await expect(page.getByText('Waiting for dispatch', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Arrive', exact: true })).toHaveCount(0);
  routeRun.status = 'in_progress';
  current.status = 'SERVICED';
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'No remaining stops' })).toBeVisible();
  await expect(page.getByText(/route is still open/i)).toBeVisible();
  await expect(page.getByRole('button', { name: /Arrive|Depart|Capture signature/ })).toHaveCount(0);
  routeRun.status = 'completed';
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Route complete' })).toBeVisible();
  await expect(page.getByText(/route is still open/i)).toHaveCount(0);
});

test('offline arrival remains unconfirmed until reconnect and submits once', async ({ page, context }) => {
  await routeSession(page, 'driver');
  let arrivals = 0;
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun: run, stops: [{ ...stop, status: arrivals ? 'ARRIVED' : 'PENDING' }],
  } }));
  await page.route('**/api/route-run-stops/stop-1/mark-arrived', route => {
    arrivals++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/driver' + path);
  const arrive = page.getByRole('button', { name: 'Arrive', exact: true });
  await expect(arrive).toBeEnabled();
  await context.setOffline(true);
  try {
    await arrive.press('Enter');
    await expect(page.getByText(/waiting for a connection/i)).toBeVisible();
    await expect(arrive).toBeDisabled();
    await expect(page.getByText('Arrival recorded.')).toHaveCount(0);
    expect(arrivals).toBe(0);
  } finally {
    await context.setOffline(false);
  }
  await expect(page.getByText('Arrival recorded.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Depart', exact: true })).toBeEnabled();
  expect(arrivals).toBe(1);
});

test('server readiness, terminal evidence and proof determine route controls', async ({ page }) => {
  await routeSession(page);
  const routeRun = { ...run, status: 'planned' };
  const current = { ...stop, actualDeparture: '' };
  const stopEvents: { id: string; eventType: string; routeRunStopId: string; happenedAt: string }[] = [];
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun, stops: [current], stopEvents,
    dispatchReadiness: { ready: false, blockers: [{ code: 'CARGO', message: 'Confirm cargo before dispatch.' }] },
  } }));
  await page.goto(path);
  await expect(page.getByText('Confirm cargo before dispatch.')).toBeVisible();
  await expect(page.getByTestId('route-run-start-button')).toHaveCount(0);
  routeRun.status = 'in_progress';
  current.status = 'SKIPPED';
  current.actualDeparture = '2026-12-15T13:32:00Z';
  current.proofRequired = true;
  await page.reload();
  await expect(page.getByText(/check the departure and recorded outcome/i)).toBeVisible();
  const close = page.getByTestId('route-run-complete-button');
  await expect(close).toHaveCount(0);
  stopEvents.push({ id: 'event-1', eventType: 'SKIPPED', routeRunStopId: current.id, happenedAt: current.actualDeparture });
  await page.reload();
  await expect(close).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Mark arrived' })).toHaveCount(0);
  current.status = stopEvents[0].eventType = 'SERVICED';
  await page.reload();
  await expect(page.getByText(/Check required proof for stop 1/)).toBeVisible();
  await expect(close).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add proof' })).toBeEnabled();
});

test('viewers see stop history and identifiers without dispatcher controls', async ({ page }) => {
  await routeSession(page, 'viewer');
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun: run, stops: [stop],
  } }));
  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Route east-123' })).toHaveAccessibleDescription(/route-east-123/);
  await page.getByText('Stop identifiers and exact times').press('Enter');
  await expect(page.getByText('Planned: 2026-12-15T13:10:00.000Z')).toBeVisible();
  await expect(page.getByRole('button', { name: /Mark arrived|Add note|Add proof|Copy tracking link|New exception/ })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message driver' })).toHaveCount(0);
});
