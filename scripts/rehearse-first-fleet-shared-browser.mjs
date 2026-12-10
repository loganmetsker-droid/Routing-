// Real local customer sessions and data, not preview. Delay the new company's
// genuine Jobs GET to make any previously cached company data observable.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';
import { signIn } from './rehearse-first-fleet-import.mjs';
import { signedApi } from './rehearse-first-fleet-driver.mjs';

const uuid = value => { assert.match(value, /^[0-9a-f-]{36}$/i); return value; };
const jobsNav = page => page.getByRole('navigation').getByRole('link', { name: 'Jobs', exact: true });
const jobCard = (page, id) => page.getByRole('button', { name: 'View job ' + id, exact: true });

// Seed only through the actual authenticated API in separate disposable sessions.
async function fixture(browser, stack, email, customerName) {
  const prep = await signIn(browser, { ...stack, ownerEmail: email });
  try {
    const { job } = await signedApi(prep.page, stack.api, 'jobs', { customerName,
      deliveryAddress: 'Synthetic shared workstation stop', deliveryLocation: { lat: 39.1, lng: -94.54 } });
    const id = uuid(job.id), org = uuid(prep.organizationId);
    assert.equal(stack.checkDb(`SELECT count(*) FROM jobs WHERE id='${id}' AND organization_id='${org}'`), '1');
    return { id, org, customerName };
  } finally { await prep.context.close(); }
}

async function screenshot(page, name) {
  if (!process.env.FLEET_SCREENSHOT_DIR) return;
  const file = join(process.env.FLEET_SCREENSHOT_DIR, name + '.png');
  assert.ok(!existsSync(file), 'Use an empty evidence directory');
  await page.screenshot({ path: file, animations: 'disabled' });
}

async function exercise(browser, stack, failedLogout) {
  const scenario = failedLogout ? 'unconfirmed' : 'confirmed';
  const a = await fixture(browser, stack, stack.ownerEmail, 'Company A private job ' + scenario);
  const shared = await signIn(browser, stack), page = shared.page;
  try {
    const documentId = randomUUID();
    // This in-memory marker is lost on a hard navigation; storage alone would
    // mask a test that accidentally resets the React Query client.
    await page.evaluate(id => { window.__sharedFleetDocument = id; }, documentId);
    await jobsNav(page).click();
    await expect(jobCard(page, a.id)).toContainText(a.customerName);
    assert.equal(await page.evaluate(() => window.__sharedFleetDocument), documentId);

    let peer;
    const peerDocument = randomUUID();
    if (!failedLogout) {
      peer = await shared.context.newPage();
      await peer.goto('/jobs'); await expect(jobCard(peer, a.id)).toContainText(a.customerName);
      await peer.evaluate(id => { window.__sharedFleetDocument = id; }, peerDocument);
      await page.bringToFront();
    }
    const logout = stack.api + '/api/auth/logout';
    if (failedLogout) {
      await page.route(logout, route => route.request().method() === 'POST'
        ? route.fulfill({ status: 503, json: { message: 'Synthetic transfer failure' } }) : route.continue());
    }
    const logoutResult = page.waitForResponse(r => r.url() === logout && r.request().method() === 'POST');
    await page.getByRole('button', { name: /Open account menu for/i }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).press('Enter');
    assert.equal((await logoutResult).status(), failedLogout ? 503 : 201);
    await page.waitForURL(url => url.pathname === '/login');
    assert.equal(await page.evaluate(() => window.__sharedFleetDocument), documentId);
    assert.equal(await page.evaluate(() => Boolean(localStorage.getItem('authToken'))), false);
    if (failedLogout) await expect(page.getByText(/server session revocation could not be confirmed/i)).toBeVisible();
    assert.equal(stack.checkDb(`SELECT (revoked_at IS NOT NULL)::int FROM auth_sessions WHERE id='${uuid(shared.sessionId)}'`),
      failedLogout ? '0' : '1');
    if (peer) {
      await expect(jobCard(peer, a.id)).toHaveCount(0, { timeout: 10000 });
      await expect(peer.getByTestId('login-email')).toBeVisible({ timeout: 10000 });
      assert.equal(await peer.evaluate(() => window.__sharedFleetDocument), peerDocument);
    }

    await page.evaluate(label => {
      const watch = { leaked: false, samples: 0 };
      const check = () => { watch.samples++; if (document.body.innerText.includes(label)) watch.leaked = true; };
      const observer = new MutationObserver(check);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      let frame;
      const paint = () => { check(); frame = requestAnimationFrame(paint); };
      frame = requestAnimationFrame(paint); check();
      window.__sharedFleetWatch = watch;
      window.__stopSharedWatch = () => { observer.disconnect(); cancelAnimationFrame(frame); };
    }, a.customerName);
    // This disposable local-config provider bootstraps the 'default' slug.
    // Reserve an independent workspace rather than assigning B to A's company.
    assert.equal(stack.checkDb(`WITH renamed AS (UPDATE organizations SET slug='synthetic-shared-a'
      WHERE id='${a.org}' AND slug='default' RETURNING id) SELECT count(*) FROM renamed`), '1');
    await stack.useActor('secondOwner');
    const b = await fixture(browser, stack, stack.secondOwnerEmail, 'Company B private job ' + scenario);
    assert.notEqual(a.org, b.org); assert.notEqual(a.id, b.id);
    await page.bringToFront();

    const bApi = stack.api + '/api/jobs';
    let openGate, held = 0;
    const hold = new Promise(ok => { openGate = ok; });
    await page.route(url => url.origin === stack.api && url.pathname === '/api/jobs', async route => {
      if (route.request().method() === 'GET') { held++; await hold; }
      await route.continue().catch(() => {}); // navigation may cancel an obsolete request
    });
    try {
      await page.getByTestId('login-email').fill(stack.secondOwnerEmail);
      await page.getByTestId('login-password').fill(stack.password);
      const login = page.waitForResponse(r => r.url() === stack.api + '/api/auth/login' && r.request().method() === 'POST');
      await page.getByTestId('login-submit').press('Enter');
      const response = await login; assert.equal(response.status(), 201);
      const { data } = await response.json(); assert.equal(data.user.organizationId, b.org);
      assert.notEqual(data.sessionId, shared.sessionId);
      await page.waitForURL(url => url.pathname === '/dashboard');
      await jobsNav(page).click(); await page.waitForURL(url => url.pathname === '/jobs');
      await expect.poll(() => held, { timeout: 10000 }).toBeGreaterThan(0);
      await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
      assert.equal(await page.evaluate(() => window.__sharedFleetDocument), documentId);
      assert.equal(await page.evaluate(() => window.__sharedFleetWatch.leaked), false, 'Previous company rendered during the account transition');
      await expect(jobCard(page, a.id)).toHaveCount(0); await expect(jobCard(page, b.id)).toHaveCount(0);
      await screenshot(page, scenario + '-before-b-readback');
      const read = page.waitForResponse(r => r.url().split('?')[0] === bApi && r.request().method() === 'GET' && r.ok());
      openGate();
      const payload = (await (await read).json()).data.items;
      assert.ok(Array.isArray(payload) && payload.some(job => job.id === b.id) && payload.every(job => job.id !== a.id));
      await expect(jobCard(page, b.id)).toContainText(b.customerName);
      await expect(jobCard(page, a.id)).toHaveCount(0);
      assert.equal(await page.evaluate(() => window.__sharedFleetDocument), documentId);
      const watch = await page.evaluate(() => { window.__stopSharedWatch(); return window.__sharedFleetWatch; });
      assert.ok(watch.samples > 2 && !watch.leaked, 'Previous company rendered after sign-out');
      await screenshot(page, scenario + '-after-b-readback');
      if (peer) await expect(jobCard(peer, a.id)).toHaveCount(0);
    } finally { openGate(); }
    console.log('PASS ' + scenario + ' logout: database state matched, same document and tab, distinct real companies, no prior job on observed DOM changes/frames before or after the delayed new-company GET.');
    if (peer) console.log('PASS second open tab removed the signed-out company job and displayed sign-in without reload.');
  } finally { await shared.context.close(); }
}

assert.equal(process.argv.length, 2, 'No application or database targets accepted');
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
try {
  for (const failed of [false, true]) await withFirstFleetLocalStack(stack => exercise(browser, stack, failed));
} finally { await browser.close(); }
