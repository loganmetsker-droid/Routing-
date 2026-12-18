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
    await page.getByLabel(/BOL file/i).setInputFiles({
      name: 'qa-bol.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\n% Trovan QA BOL\n'),
    });
    await expect(page.getByText(/BOL uploaded/i)).toBeVisible();

    await expect(page.getByRole('button', { name: /upload document/i })).toBeVisible();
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
