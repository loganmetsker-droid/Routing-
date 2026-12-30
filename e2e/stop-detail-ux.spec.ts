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

test('unsent drafts survive proof retry and stay with their original stop', async ({ page, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Local synthetic stops only');
  await page.setViewportSize({ width: 390, height: 844 });
  await routeSession(page, 'driver');
  const first = { ...stop, status: 'ARRIVED', actualArrival: '2026-12-15T13:10:00Z',
    proofRequirements: { ...stop.proofRequirements, bol: 'required' },
    presentation: { access: { code: 'TEST', codeRequired: true } } };
  const second = { ...stop, id: 'stop-2', jobId: 'job-second', stopSequence: 2 };
  const proof = { id: 'proof-1', routeRunStopId: first.id, type: 'BOL' };
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/route-')) {
      writes.push(new URL(request.url()).pathname.split('/').pop()!);
    }
  });
  let accepted = false;
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun: { ...run, jobCount: 2 }, stops: [first, second], proofArtifacts: accepted ? [proof] : [],
  } }));
  await page.route('**/api/route-run-stops/stop-1/proof-file', route => {
    accepted = true;
    first.presentation.access.code = 'NEXT';
    return route.fulfill({ status: 201, json: { ok: true, proof } });
  });
  await page.route('**/api/route-run-stops/stop-1/serviced', route => {
    first.status = 'SERVICED';
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/driver' + path);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const note = page.getByRole('textbox', { name: 'Driver note' });
  const message = page.getByRole('textbox', { name: 'Message dispatch' });
  const drafts = async (mode: 'write' | 'retain' | 'empty') => {
    for (const [open, field, close, text] of [
      ['Open stop details', note, 'Close stop details', 'First stop note'],
      ['Open dispatch messages', message, 'Close messages', 'First stop question'],
    ] as const) {
      await button(open).press('Enter');
      if (mode === 'write') await field.fill(text);
      else await expect.soft(field).toHaveValue(mode === 'empty' ? '' : text, { timeout: 1500 });
      await button(close).press('Enter');
      await expect(field).toBeHidden();
    }
  };
  await drafts('write');
  const chooser = page.waitForEvent('filechooser');
  await button('Upload BOL').press('Enter');
  await (await chooser).setFiles([]);
  await drafts('retain');
  const file = page.getByLabel('BOL file');
  await file.setInputFiles({ name: 'unsupported.heic', mimeType: 'image/heic', buffer: Buffer.from('test') });
  await expect(page.getByRole('alert').filter({ hasText: 'Choose a JPEG, PNG, WebP, or PDF file.' })).toBeVisible();
  await drafts('retain');
  expect(writes).toEqual([]);
  await button('Reveal').press('Enter');
  await expect(button('Hide')).toBeVisible();
  await file.setInputFiles({ name: 'bol.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  await expect(button('Depart')).toBeEnabled();
  await expect(button('Reveal')).toBeVisible();
  await expect(page.getByText('NEXT', { exact: true })).toHaveCount(0);
  await drafts('retain');
  await button('Depart').press('Enter');
  await expect(page.getByRole('heading', { name: 'Stop 2 of 2' })).toBeVisible();
  await drafts('empty');
  expect(writes).toEqual(['proof-file', 'serviced']);
});

for (const kind of ['note', 'message'] as const) {
  test(`a late ${kind} success only clears the submitted draft`, async ({ page, baseURL }) => {
    test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Local synthetic stops only');
    await routeSession(page, 'driver');
    const arrived = { ...stop, status: 'ARRIVED', actualArrival: '2026-12-15T13:10:00Z' };
    await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
      routeRun: run, stops: [arrived],
    } }));
    const note = kind === 'note';
    const endpoint = note ? '/route-run-stops/stop-1/note' : '/route-runs/route-east-123/messages';
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const received: unknown[] = [];
    await page.route('**/api' + endpoint, async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      received.push(route.request().postDataJSON());
      await held;
      return route.fulfill({ json: note ? { ok: true } : { message: {
        id: 'reply-' + received.length, routeRunStopId: stop.id, body: route.request().postDataJSON().body,
      } } });
    });
    await page.goto('/driver' + path);
    await page.getByRole('button', { name: note ? 'Open stop details' : 'Open dispatch messages' }).press('Enter');
    const field = page.getByRole('textbox', { name: note ? 'Driver note' : 'Message dispatch' });
    const submit = page.getByRole('button', { name: note ? 'Save note' : 'Send message' });
    await field.fill('First draft');
    await submit.press('Enter');
    try {
      await expect.poll(() => received.length).toBe(1);
      await field.fill('Later draft');
    } finally { release(); }
    await expect(submit).toBeEnabled();
    await expect(field).toHaveValue('Later draft');
    await submit.press('Enter');
    await expect(field).toHaveValue('');
    expect(received).toEqual(['First draft', 'Later draft'].map(text =>
      note ? { note: text } : { body: text, routeRunStopId: stop.id }));
  });
}

test('driver site privacy: leaving the stop view conceals a revealed code', async ({ page, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Local synthetic stops only');
  await routeSession(page, 'driver');
  const instructions = 'Check in at the receiving desk.';
  const current = { ...stop, presentation: {
    instructions, access: { code: 'TEST', codeRequired: true },
  } };
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun: run, stops: [current],
  } }));
  await page.goto('/driver' + path);
  const summary = page.getByText('Delivery instructions', { exact: true });
  const reveal = page.getByRole('button', { name: 'Reveal', exact: true });
  const hide = page.getByRole('button', { name: 'Hide', exact: true });
  const placeholder = page.getByText(current.presentation.access.code, { exact: true });
  const show = async () => {
    await reveal.press('Enter');
    await expect(placeholder).toBeVisible();
  };
  const concealed = async (transition: string) => {
    await expect(placeholder, transition).toHaveCount(0);
    await expect(reveal).toBeVisible();
  };
  await summary.press('Enter');
  await expect(page.getByText(instructions)).toBeVisible();
  await show();
  await hide.press('Enter');
  await concealed('manual hide');
  await show();
  await summary.press('Enter');
  await expect(page.getByText(instructions)).toBeHidden();
  await concealed('collapse instructions');
  await show();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await concealed('window focus loss');
  for (const [open, close] of [['Open stop details', 'Close stop details'], ['Open dispatch messages', 'Close messages']]) {
    await show();
    await page.getByRole('button', { name: open, exact: true }).press('Enter');
    const dismiss = page.getByRole('button', { name: close, exact: true });
    await expect(dismiss).toBeVisible();
    await expect(placeholder).toHaveCount(0);
    await dismiss.press('Enter');
    await expect(dismiss).toBeHidden();
    await concealed(open);
  }
  await show();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await expect(placeholder, 'page hidden').toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Workspace hidden' })).toBeVisible();
  await expect(reveal).toBeHidden();
  const checked = page.waitForResponse(r => r.url().endsWith('/api/auth/session-status') && r.status() === 204);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await checked;
  await concealed('after return');
  await show();
  await page.reload();
  await expect(reveal).toBeVisible();
  await concealed('refresh');
});

test('driver site privacy: signing and session loss do not expose a prior reveal', async ({ page, context, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Local synthetic stops only');
  await page.setViewportSize({ width: 390, height: 844 });
  await routeSession(page, 'driver');
  const current = { ...stop, status: 'ARRIVED', actualArrival: '2026-12-15T13:10:00Z',
    proofRequired: true, proofRequirements: { ...stop.proofRequirements, signature: 'required' },
    presentation: { access: { code: 'TEST', codeRequired: true } } };
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun: run, stops: [current],
  } }));
  const other = await context.newPage();
  await other.route('**/synthetic-session', route => route.fulfill({ contentType: 'text/html', body: '<title>Session</title>' }));
  await other.goto('/synthetic-session');
  await page.bringToFront();
  await page.goto('/driver' + path);
  const reveal = page.getByRole('button', { name: 'Reveal', exact: true });
  const placeholder = page.getByText(current.presentation.access.code, { exact: true });
  await reveal.press('Enter');
  await expect(placeholder).toBeVisible();
  await page.getByRole('button', { name: 'Capture signature' }).press('Enter');
  await expect(page.getByLabel('Signature canvas')).toBeVisible();
  await expect(placeholder).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(reveal).toBeVisible();
  await reveal.press('Enter');
  await expect(placeholder).toBeVisible();
  await other.evaluate(() => localStorage.removeItem('authToken'));
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
  await expect(placeholder).toHaveCount(0);
  await expect(reveal).toHaveCount(0);
});

test('successive stops do not share expanded instructions or a revealed access code', async ({ page, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Local synthetic stops only');
  await page.setViewportSize({ width: 320, height: 680 });
  await routeSession(page, 'driver');
  const firstDirections = 'Use the loading ramp. '.repeat(16) + 'Wait for the dock signal.';
  const nextDirections = 'Use the side entrance.';
  // The same placeholder at both stops ensures that the stop identity matters.
  const access = { code: 'TEST', codeRequired: true };
  const first = { ...stop, status: 'ARRIVED', actualArrival: '2026-12-15T13:10:00Z',
    presentation: { instructions: firstDirections, access } };
  const second = { ...stop, id: 'stop-2', jobId: 'job-second', stopSequence: 2,
    presentation: { instructions: nextDirections, access } };
  let departures = 0;
  await page.route('**/api/route-runs/route-east-123', route => route.fulfill({ json: {
    routeRun: { ...run, jobCount: 2 }, stops: [first, second],
  } }));
  await page.route('**/api/route-run-stops/stop-1/serviced', route => {
    departures++;
    first.status = 'SERVICED';
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/driver' + path);
  const instructions = page.getByText('Delivery instructions', { exact: true });
  const reveal = page.getByRole('button', { name: 'Reveal', exact: true });
  await instructions.press('Enter');
  await expect(page.getByText(firstDirections, { exact: true })).toBeVisible();
  await reveal.press('Enter');
  await expect(page.getByRole('button', { name: 'Hide', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Depart', exact: true }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Stop 2 of 2' })).toBeVisible();
  await expect(page.getByText(firstDirections, { exact: true })).toHaveCount(0);
  await expect(page.getByText(nextDirections, { exact: true })).toBeHidden();
  await expect(reveal).toBeVisible();
  await expect(page.getByText(access.code, { exact: true })).toHaveCount(0);
  await instructions.press('Enter');
  await expect(page.getByText(nextDirections, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Stop 2 of 2' })).toBeVisible();
  await expect(page.getByText(nextDirections, { exact: true })).toBeHidden();
  await expect(reveal).toBeVisible();
  expect(departures).toBe(1);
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
  // Lose connectivity during the keyboard activation. After the privacy mask
  // opens, a new activation of the hidden stop must not be possible.
  const button = await arrive.elementHandle();
  await arrive.evaluate(node => node.addEventListener('click', () => {
    window.dispatchEvent(new Event('offline'));
  }, { once: true, capture: true }));
  await arrive.press('Enter');
  await context.setOffline(true);
  try {
    const mask = page.getByRole('dialog', { name: 'Workspace hidden' });
    await expect(mask).toBeVisible();
    await expect(arrive).toBeHidden();
    await expect(mask.getByText(/waiting for a connection/i)).toBeVisible();
    await expect.poll(() => button!.isDisabled()).toBe(true);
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
