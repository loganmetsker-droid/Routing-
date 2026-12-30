import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';
import { loadStartedPreviewRoute } from './helpers/started-preview-route';
import { readFileSync } from 'node:fs';

const authToken =
  process.env.STAGING_DRIVER_AUTH_TOKEN ||
  process.env.LAUNCH_AUDIT_DRIVER_AUTH_TOKEN ||
  process.env.LAUNCH_AUDIT_AUTH_TOKEN ||
  process.env.STAGING_AUTH_TOKEN ||
  '';

async function gotoReady(page: Page, routePath: string) {
  await preparePreviewSession(page, {
    role: 'driver',
    authToken,
    resetPreviewState: false,
  });
  await page.goto(routePath, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  await page.locator('#root').waitFor({ state: 'visible', timeout: 10_000 });
  await page.waitForLoadState('networkidle', { timeout: 12_000 }).catch(() => {});
  await expect(page.getByText(/Workspace Failed To Render/i)).toHaveCount(0);
  await expect(page.getByText(/Preview mode is enabled/i)).toHaveCount(0);
}

async function drawSignature(page: Page) {
  const canvas = page.getByLabel(/signature canvas/i);
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();
  if (!box) return;
  await page.mouse.move(box.x + box.width * 0.18, box.y + box.height * 0.58);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.34, box.y + box.height * 0.38);
  await page.mouse.move(box.x + box.width * 0.52, box.y + box.height * 0.68);
  await page.mouse.move(box.x + box.width * 0.76, box.y + box.height * 0.42);
  await page.mouse.up();
}

async function expectNoHorizontalOverflow(page: Page) {
  const metrics = await page.evaluate(() => ({
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    bodyClientWidth: document.body.clientWidth,
  }));
  expect(metrics.docScrollWidth).toBeLessThanOrEqual(metrics.docClientWidth + 1);
  expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(metrics.bodyClientWidth + 1);
}

test.describe('driver document location policy', () => {
  test.use({ serviceWorkers: 'block', geolocation: { latitude: 39.1, longitude: -94.6 } });
  for (const granted of [true, false]) {
    test(`explicit location sharing with browser permission ${granted ? 'allowed' : 'denied'}`, async ({ page, context, baseURL, browserName }) => {
      test.skip(!baseURL || !['127.0.0.1', 'localhost'].includes(new URL(baseURL).hostname) || !!authToken,
        'Synthetic permissions are local only');
      await page.setViewportSize(granted ? { width: 390, height: 844 } : { width: 1280, height: 850 });
      await context.grantPermissions(granted ? ['geolocation'] : [], { origin: baseURL });
      const { default: worker } = await import('../workers/customer.mjs');
      const policy = readFileSync('frontend/public/_headers', 'utf8').match(/^  Permissions-Policy: (.+)$/m)![1];
      const documentPolicies = new Map<string, string | undefined>();
      page.on('response', response => {
        if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
          documentPolicies.set(new URL(response.url()).pathname, response.headers()['permissions-policy']);
        }
      });
      // Pass the compiled local HTML through the real edge handler, never contact a hosted Worker.
      await page.route('**/driver**', async route => {
        if (!route.request().isNavigationRequest()) return route.continue();
        const local = await route.fetch();
        const url = new URL(route.request().url());
        const result = await worker.fetch(new Request('https://customer-stage.trytrovan.com' + url.pathname), {
          ASSETS: { fetch: () => new Response(null, { status: local.status(), headers: {
            'Content-Type': local.headers()['content-type'], 'Permissions-Policy': policy,
          } }) },
        });
        await route.fulfill({ response: local, headers: { ...local.headers(), ...Object.fromEntries(result.headers) } });
      });
      async function expectLocationPolicy(allowed: boolean) {
        const header = documentPolicies.get(new URL(page.url()).pathname);
        expect(header).toBe(allowed ? policy.replace('geolocation=()', 'geolocation=(self)') : policy);
        // WebKit lacks Chromium's introspection API. Both engines must also
        // exercise the real permission outcome through the Location button.
        const effective = await page.evaluate(() => (document as Document & {
          featurePolicy?: { allowsFeature(feature: string): boolean };
        }).featurePolicy?.allowsFeature('geolocation'));
        if (browserName === 'chromium' || effective !== undefined) expect(effective).toBe(allowed);
      }
      await gotoReady(page, '/driver');
      await expectLocationPolicy(false);
      await page.getByRole('link', { name: /start stop flow/i }).first().click();
      const share = page.getByRole('button', { name: 'Location', exact: true });
      await expect(share).toBeVisible();
      await expectLocationPolicy(true);
      await share.click();
      await expect(page.getByText(granted ? /Location shared with dispatch/i : /Location permission denied/i)).toBeVisible();
      if (!granted) await expect(page.getByText(/Location shared with dispatch/i)).toHaveCount(0);
      await page.goBack();
      await expect(page.getByRole('link', { name: /start stop flow/i }).first()).toBeVisible();
      await expectLocationPolicy(false);
    });
  }
});

test.describe('driver mobile execution flow', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('driver-only session is redirected away from dispatch console routes', async ({ page }) => {
    await gotoReady(page, '/dispatch');
    await expect(page).toHaveURL(/\/driver$/);
    await expect(page.getByText(/Dispatcher console|Dispatch Board|Routing workspace|Dashboard/i)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /Anna Quinn/i })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test('driver waits for dispatch, then completes proof, message, and departure', async ({ page }) => {
    const failedResponses: string[] = [];
    page.on('response', (response) => {
      if (response.status() >= 500) {
        failedResponses.push(`${response.status()} ${response.url()}`);
      }
    });

    await gotoReady(page, '/driver');
    await expect(page.getByRole('heading', { name: /Anna Quinn/i })).toBeVisible();
    await expect(page.getByText(/Dispatcher console|Dispatch Board|Routing workspace|Dashboard/i)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await page.getByRole('link', { name: /start stop flow/i }).first().click();

    await expect(page.getByRole('heading', { name: /Stop 1 of 1/i })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expect(page.getByRole('button', { name: /^Depart$/i })).toHaveCount(0);

    if (!authToken) {
      await expect(page.getByText('Waiting for dispatch', { exact: true })).toBeVisible();
      await expect(page.getByText('Route refreshed.', { exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Refresh route', exact: true }).press('Enter');
      await expect(page.getByText('Route refreshed.', { exact: true })).toBeVisible();
      await expect(page.getByText('Waiting for dispatch', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Arrive$/i })).toHaveCount(0);
      expect(await loadStartedPreviewRoute(page, 'route-beta-002')).toBe(true);
    } else {
      await page.getByRole('button', { name: /^Arrive$/i }).click();
      await expect(page.getByText(/Arrival recorded/i)).toBeVisible();
    }
    await expect(page.getByRole('button', { name: /capture signature/i })).toBeVisible();

    await page.getByRole('button', { name: 'Stop details', exact: true }).click();
    await page.getByLabel(/driver note/i).fill('Gate was clear during Playwright QA.');
    await page.getByRole('button', { name: /save note/i }).click();
    await expect(page.getByText(/Note saved/i)).toBeVisible();
    await page.getByRole('button', { name: /close stop details/i }).click();

    await page.getByRole('button', { name: 'Message dispatch', exact: true }).click();
    await page.getByLabel(/message dispatch/i).fill('Playwright QA check-in from driver.');
    await page.getByRole('button', { name: /send message/i }).click();
    await expect(page.getByText('Playwright QA check-in from driver.')).toBeVisible();
    await page.getByRole('button', { name: /close messages/i }).click();

    await page.getByRole('button', { name: /capture signature/i }).click();
    await page.getByLabel(/signer name/i).fill('Pat Receiver');
    await drawSignature(page);
    await expect(page.getByRole('button', { name: /accept signature/i })).toBeEnabled();
    await page.getByRole('button', { name: /accept signature/i }).click();

    await expect(page.getByText(/Signature captured/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /upload bol/i })).toBeVisible();
    const bolFile = page.getByLabel(/BOL file/i);
    await expect(bolFile).toHaveAttribute('accept', 'image/jpeg,image/png,image/webp,application/pdf');
    await bolFile.setInputFiles({
      name: 'qa-original.heic', mimeType: 'image/heic', buffer: Buffer.from('synthetic original'),
    });
    await expect(page.getByText('Choose a JPEG, PNG, WebP, or PDF file.')).toBeVisible();
    await expect(page.getByText('BOL uploaded.')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /upload bol/i })).toBeEnabled();
    await page.getByLabel(/BOL file/i).setInputFiles({
      name: 'qa-bol.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\n% Trovan QA BOL\n'),
    });
    await expect(page.getByText(/BOL uploaded/i)).toBeVisible();

    await expect(page.getByRole('button', { name: /upload document/i })).toBeVisible();
    await expect(page.getByLabel(/Document file/i)).toHaveAttribute('accept', 'image/jpeg,image/png,image/webp,application/pdf');
    await page.getByLabel(/Document file/i).setInputFiles({
      name: 'empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0),
    });
    await expect(page.getByText('The selected file is empty. Choose a different file.')).toBeVisible();
    await expect(page.getByText('Document uploaded.')).toHaveCount(0);
    await page.getByLabel(/Document file/i).setInputFiles({
      name: 'qa-document.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\n% Trovan QA document\n'),
    });
    await expect(page.getByText(/Document uploaded/i)).toBeVisible();

    await expect(page.getByRole('button', { name: /^Depart$/i })).toBeEnabled();
    await page.getByRole('button', { name: /^Depart$/i }).click();

    await expect(page.getByText('Departure recorded.', { exact: true })).toBeVisible();
    // Preview explicitly closes this route. Real dispatch may still have
    // follow-up work; its distinct state is covered by the live local rehearsal.
    await expect(page.getByRole('heading', { level: 1, name: 'Route complete' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    expect(failedResponses).toEqual([]);
  });
});

test('a narrow driver screen can open and close delivery instructions with the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await gotoReady(page, '/driver');
  await page.getByRole('link', { name: /start stop flow/i }).first().click();
  const summary = page.getByText('Delivery instructions', { exact: true });
  const text = page.getByText('Use the loading dock entrance.', { exact: true });
  await expect(summary).toBeVisible();
  await expect(text).toBeHidden();
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(text).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press('Enter');
  await expect(text).toBeHidden();
  await expect(summary).toBeFocused();
});

test('a driver can read unbroken site directions and reach proof controls with enlarged text', async ({ page, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1' || !!authToken, 'Synthetic site fixture is loopback only');
  await page.setViewportSize({ width: 320, height: 680 });
  await gotoReady(page, '/driver');
  const address = 'NorthWarehouse'.repeat(5);
  const gate = 'UseEastLoadingEntrance'.repeat(4);
  const notes = 'KeepTheEmergencyLaneClear'.repeat(3);
  await page.evaluate(({ address, gate, notes }) => {
    const state = JSON.parse(localStorage.getItem('trovan-preview-state-v2')!);
    const route = state.routes.find((row: { id: string }) => row.id === 'route-beta-002');
    const job = state.jobs.find((row: { id: string }) => row.id === route.jobIds[0]);
    job.deliveryAddress = address;
    job.routingRequirements = { ...job.routingRequirements, site: {
      gateInstructions: gate, accessNotes: notes, accessCodeRequired: true, accessCode: 'TEST',
    } };
    localStorage.setItem('trovan-preview-state-v2', JSON.stringify(state));
  }, { address, gate, notes });
  await page.goto('/driver/route-runs/route-beta-002');
  expect(await loadStartedPreviewRoute(page, 'route-beta-002')).toBe(true);
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  await page.getByText('Delivery instructions', { exact: true }).press('Enter');
  await expect(page.getByText('Use the loading dock entrance.', { exact: true })).toBeVisible();
  for (const label of [address, 'Access code required', gate, notes, 'Reveal', 'Capture signature']) {
    const line = label === 'Capture signature' || label === 'Reveal'
      ? page.getByRole('button', { name: label, exact: true })
      : page.getByText(label, { exact: true });
    await expect(line).toBeVisible();
    // The outer page hides horizontal overflow. Check the actual text fragments,
    // including their clipping ancestors, rather than only the page scroll width.
    expect.soft(await line.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      let left = 0;
      let right = window.innerWidth;
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (getComputedStyle(node).overflowX === 'visible') continue;
        const rect = node.getBoundingClientRect();
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
      const fragments = Array.from(text.getClientRects());
      return fragments.length > 0 && fragments.every(rect => rect.left >= left - 1 && rect.right <= right + 1);
    }), label).toBe(true);
  }
  const proof = page.getByRole('button', { name: /capture signature/i });
  await proof.scrollIntoViewIfNeeded();
  await expect(proof).toBeInViewport({ ratio: 0.99 });
  await proof.click();
  await expect(page.getByLabel(/signature canvas/i)).toBeVisible();
});

test('driver manifest checks once on stale return and removes denied assignments', async ({ page, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1' || !!authToken, 'Local synthetic assignments only');
  await preparePreviewSession(page, { role: 'driver', authToken: 'synthetic-assignment-session' });
  await page.clock.install({ time: new Date('2030-01-02T05:59:15Z') });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
    id: 'test-user', organizationId: 'test-fleet', role: 'driver', roles: ['DRIVER'],
  } } }));
  await page.route('**/api/organizations/current', route => route.fulfill({ json: {
    organization: { id: 'test-fleet', serviceTimezone: 'America/Chicago' },
  } }));
  const driver = { id: 'test-driver', firstName: 'Local', lastName: 'Driver' };
  let checks = 0;
  let mode: 'active' | 'denied' | 'timeout' | 'empty' = 'active';
  await page.route('**/api/driver/manifest', route => {
    checks++;
    if (mode === 'timeout') return route.abort('timedout');
    if (mode === 'denied') return route.fulfill({ status: 403, json: { message: 'Assignment unavailable' } });
    const items = mode === 'empty' ? [] : [{
      routeRun: { id: 'route-one', status: 'in_progress', actualStart: '2030-01-02T05:00:00Z' },
      stops: [{ id: 'visit-one', status: 'DISPATCHED', presentation: { customerName: 'Test receiver' } }],
    }];
    return route.fulfill({ json: { data: { driver, items } } });
  });
  await page.goto('/driver?dataMode=live');
  const visibility = (hidden: boolean) => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
    // Both the page clock (document) and query focus manager (window) observe this event.
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  }, hidden);
  const next = page.getByText('Test receiver', { exact: true });
  await expect(next).toBeVisible();
  await expect(page.getByText(/Today · Started/)).toBeVisible();
  await visibility(true);
  await page.clock.fastForward(125_000);
  expect(checks).toBe(1);
  await visibility(false);
  await expect(page.getByText(/Overnight · Started/)).toBeVisible();
  await expect.poll(() => checks).toBe(2);
  await expect(page.getByText(/Last checked/)).toBeVisible();
  await visibility(true);
  await visibility(false);
  await page.clock.fastForward(1500);
  expect(checks).toBe(2);
  mode = 'denied';
  await page.getByRole('button', { name: 'Refresh assignments' }).press('Enter');
  await expect(page.getByText('Couldn’t load assigned routes')).toBeVisible();
  await expect(page.getByText(/Assignments refreshed/)).toHaveCount(0);
  await expect(next).toHaveCount(0);
  await expect(page.getByText('No assigned routes')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Start stop flow' })).toHaveCount(0);
  expect(checks).toBe(3);
  mode = 'timeout';
  const retry = page.getByRole('button', { name: 'Retry' });
  await retry.press('Enter');
  // One initial read and one bounded transport retry. Neither restores the denied route.
  await expect.poll(() => checks).toBe(5);
  await expect(page.getByText('Couldn’t load assigned routes')).toBeVisible();
  await expect(next).toHaveCount(0);
  await expect(page.getByText('No assigned routes')).toHaveCount(0);
  mode = 'empty';
  await retry.press('Enter');
  await expect(page.getByText('No assigned routes')).toBeVisible();
  await expect(next).toHaveCount(0);
  expect(checks).toBe(6);
});

test('driver assignments show when the list was checked and can refresh explicitly', async ({ page }) => {
  await gotoReady(page, '/driver');
  await expect(page.getByText('Today route', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/Last checked/)).toBeVisible();
  const refresh = page.getByRole('button', { name: 'Refresh assignments' });
  await expect(page.getByText(/Assignments refreshed/)).toHaveCount(0);
  await refresh.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Assignments refreshed/)).toBeVisible();
  await expect(page.getByRole('heading', { name: /Anna Quinn/i })).toBeVisible();
  await expect(refresh).toBeEnabled();
});

test('a revealed site code is hidden again when the driver returns to the tab', async ({ page, baseURL }) => {
  test.skip(!baseURL || new URL(baseURL).hostname !== '127.0.0.1' || !!authToken, 'Synthetic site-code fixture is loopback only');
  await gotoReady(page, '/driver');
  await page.evaluate(() => {
    const state = JSON.parse(localStorage.getItem('trovan-preview-state-v2')!);
    const route = state.routes.find((row: { id: string }) => row.id === 'route-beta-002');
    const job = state.jobs.find((row: { id: string }) => row.id === route.jobIds[0]);
    job.routingRequirements = { ...job.routingRequirements, site: { accessCodeRequired: true, accessCode: 'FIXTURE-GATE-421' } };
    localStorage.setItem('trovan-preview-state-v2', JSON.stringify(state));
  });
  await page.goto('/driver/route-runs/route-beta-002');
  const reveal = page.getByRole('button', { name: 'Reveal', exact: true });
  await expect(reveal).toBeVisible();
  await expect(page.getByText('FIXTURE-GATE-421', { exact: true })).toHaveCount(0);
  await reveal.press('Enter');
  await expect(page.getByText('FIXTURE-GATE-421', { exact: true })).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('FIXTURE-GATE-421', { exact: true })).toHaveCount(0);
  await expect(reveal).toBeVisible();
});
