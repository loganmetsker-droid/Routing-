import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';

// Deliberately outside the preview suite. No injected session, seeded job, intercepted API reply,
// shared database, public routing endpoint or fallback override. Each run owns its test stack.
const csv = readFileSync(new URL('../e2e/fixtures/first-fleet-jobs.csv', import.meta.url), 'utf8');
const names = ['Synthetic Stop One', 'Synthetic Stop Two'];
const expectUuid = value => assert.match(value, /^[0-9a-f-]{36}$/i);

export async function signIn(browser, { api, web, ownerEmail, driverEmail, password }, role = 'owner') {
  assert.ok(['owner', 'driver'].includes(role));
  const context = await browser.newContext({ baseURL: web, serviceWorkers: 'block' });
  // Only restrict outbound requests. Every allowed request goes to the actual application.
  await context.route(/^https?:/, route => [api, web].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort('blockedbyclient'));
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByTestId('login-email').fill(role === 'driver' ? driverEmail : ownerEmail);
  await page.getByTestId('login-password').fill(password);
  const result = page.waitForResponse(r => r.url() === api + '/api/auth/login' && r.request().method() === 'POST');
  await page.getByTestId('login-submit').press('Enter');
  const res = await result; assert.equal(res.status(), 201);
  const { sessionId, user } = (await res.json()).data;
  expectUuid(sessionId); expectUuid(user.organizationId);
  assert.equal(user.authProvider, 'local-config');
  if (role === 'driver') assert.deepEqual(user.roles, ['DRIVER']);
  await expect(page).toHaveURL(role === 'driver' ? /\/driver$/ : /\/dashboard$/);
  return { page, context, organizationId: user.organizationId, sessionId };
}

export async function importAndRead(browser, stack, { downloadTemplate = false } = {}) {
  const { api, checkDb } = stack;
    const writer = await signIn(browser, stack);
    const page = writer.page;
    await page.goto('/jobs');
    await page.getByRole('button', { name: 'Import CSV', exact: true }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Import Jobs', exact: true });
    await expect(dialog).toBeVisible();
    let inputBytes = Buffer.from(csv);
    if (downloadTemplate) {
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        dialog.getByRole('link', { name: 'Download CSV template' }).press('Enter'),
      ]);
      assert.equal(download.suggestedFilename(), 'trovan-job-import-template.csv');
      assert.equal(await download.failure(), null);
      const stream = await download.createReadStream();
      assert.ok(stream);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      inputBytes = Buffer.concat(chunks);
      assert.deepEqual(inputBytes, readFileSync(new URL('../frontend/public/downloads/trovan-job-import-template.csv', import.meta.url)));
    }
    const damaged = inputBytes.toString('utf8').replace('39.0839,-94.5854', '91,-94.5854');
    assert.notEqual(damaged, inputBytes.toString('utf8'), 'Second example must exercise the invalid-coordinate repair');
    const input = page.locator('input[type=file]');
    const submit = dialog.getByRole('button', { name: 'Import jobs', exact: true });
    const attempts = [];
    page.on('response', response => {
      if (response.url() === api + '/api/jobs' && response.request().method() === 'POST') attempts.push(response);
    });
    if (downloadTemplate) {
      // Previously distrusted units were silently saved as default measurements.
      // First valid row must not be written when a later row has ambiguous cargo.
      const legacy = 'customerName,deliveryAddress,weight,palletHeight,hazmat\nSynthetic One,Fixture one,,,\nSynthetic Two,Fixture two,450,52,false\n';
      await input.setInputFiles({ name: 'older-template.csv', mimeType: 'text/csv', buffer: Buffer.from(legacy) });
      await expect(dialog.getByRole('alert').filter({ hasText: /weight|palletHeight/i })).toBeVisible();
      await expect(submit).toBeDisabled();
      assert.equal(checkDb('SELECT count(*) FROM jobs'), '0'); assert.equal(attempts.length, 0);
      console.log('PASS populated obsolete measurements on row two refused before either job was written.');
    }
    await input.setInputFiles({ name: 'repair-first.csv', mimeType: 'text/csv',
      buffer: Buffer.from(damaged) });
    await expect(dialog.getByRole('alert').filter({ hasText: /Job 2.*delivery coordinates/i })).toBeVisible();
    await expect(submit).toBeDisabled();
    assert.equal(checkDb('SELECT count(*) FROM jobs'), '0'); assert.equal(attempts.length, 0);
    await input.setInputFiles({ name: 'repaired.csv', mimeType: 'text/csv', buffer: inputBytes });
    await expect(dialog.getByText(/2 rows ready/i)).toBeVisible();
    await submit.press('Enter');
    await expect(page.getByText('Imported 2 jobs into the operator queue.', { exact: true })).toBeVisible({ timeout: 15000 });
    assert.deepEqual(attempts.map(r => r.status()), [201, 201]);
    const ids = await Promise.all(attempts.map(async r => (await r.json()).data.job.id));
    ids.forEach(expectUuid); assert.equal(new Set(ids).size, 2);
    const rows = JSON.parse(checkDb("SELECT json_agg(j ORDER BY customer_name) FROM (SELECT id, organization_id, customer_name, delivery_location, routing_requirements, time_window_start AT TIME ZONE 'UTC' AS window_start_utc FROM jobs) j;"));
    assert.deepEqual(rows.map(row => row.id), ids);
    assert.deepEqual(rows.map(row => row.organization_id), [writer.organizationId, writer.organizationId]);
    assert.deepEqual(rows.map(row => row.customer_name), names);
    assert.deepEqual(rows.map(row => row.delivery_location), [{ lat: 39.1068, lng: -94.5704 }, { lat: 39.0839, lng: -94.5854 }]);
    assert.deepEqual(rows.map(row => row.window_start_utc), ['2030-01-02T15:00:00', '2030-01-02T15:00:00']);
    const verifyLoads = requirements => {
      requirements.forEach((r, i) => {
        for (const [k, value] of Object.entries({ palletCount: 1, palletLengthIn: 36, palletWidthIn: 32, palletHeightIn: 18, palletWeightLb: 70 + i * 10 })) {
          assert.equal(r.load[k], value, 'Lost template column ' + k);
        }
        assert.ok(r.hazmatClass == null, 'Blank hazmat class must not become a restriction');
      });
    };
    if (downloadTemplate) verifyLoads(rows.map(row => row.routing_requirements));
    console.log('PASS invalid second row wrote zero; corrected browser CSV returned two unique receipts and matching tenant, coordinates and UTC windows in PostgreSQL.');
    await writer.context.close();

    const reader = await signIn(browser, stack);
    assert.notEqual(reader.sessionId, writer.sessionId);
    assert.equal(reader.organizationId, writer.organizationId);
    await reader.page.goto('/jobs');
    // Dashboard may already have prefetched Jobs. Reload the actual Jobs page
    // in this independent session so the evidence is a network, not cache, read.
    await expect(reader.page).toHaveURL(/\/jobs$/);
    const [fetched] = await Promise.all([
      reader.page.waitForResponse(r => r.url() === api + '/api/jobs' && r.request().method() === 'GET'),
      reader.page.reload(),
    ]);
    assert.equal(fetched.status(), 200);
    const visible = (await fetched.json()).data.items;
    assert.deepEqual(visible.map(row => row.id).sort(), [...ids].sort());
    if (downloadTemplate) {
      verifyLoads(ids.map(id => visible.find(row => row.id === id).routingRequirements));
      console.log('PASS customer template downloaded with Enter, re-imported byte-for-byte, and both measured loads survived PostgreSQL and an independent sign-in without a corrective job edit.');
    }
    for (const name of names) await expect(reader.page.getByText(name, { exact: true }).first()).toBeVisible();
    console.log('PASS new browser context and distinct backend session read both original IDs and rendered both jobs.');
    return { reader, ids };
}

async function rehearse(stack) {
  const { api, checkDb } = stack;
  const browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  try {
    const { reader, ids } = await importAndRead(browser, stack);
    // Real authenticated backend and unavailable optimizer: no dispatch or optimistic DB claims.
    const response = await reader.page.evaluate(async ({ origin, jobIds }) => {
      const post = async (path, body) => {
        const res = await fetch(origin + '/api/' + path, { method: 'POST', headers: {
          'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('authToken'),
        }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
      };
      const vehicle = await post('vehicles', { make: 'Synthetic', model: 'Fleet rehearsal', year: 2025,
        licensePlate: 'FLEET-LOCAL-1', vehicleType: 'van', fuelType: 'diesel' });
      if (vehicle.status !== 201) return { step: 'vehicle', status: vehicle.status, error: vehicle.body.error };
      const result = await post('dispatch/routes', { vehicleId: vehicle.body.data.vehicle.id, jobIds });
      return { step: 'dispatch', status: result.status, error: result.body.error };
    }, { origin: api, jobIds: ids });
    assert.equal(response.step, 'dispatch');
    assert.equal(response.status, 400, 'Fallback route must not be published');
    assert.match(JSON.stringify(response.error), /ROUTE_QUALITY_NOT_DISPATCHABLE/);
    assert.equal(checkDb('SELECT count(*) FROM routes'), '0');
    assert.equal(checkDb('SELECT count(*) FROM route_versions'), '0');
    assert.equal(checkDb("SELECT count(*) FROM jobs WHERE assigned_route_id IS NOT NULL OR status='assigned'"), '0');
    console.log('PASS unavailable optimizer: fallback cannot publish or assign the imported jobs.');
    await reader.context.close();
  } finally { await browser.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await withFirstFleetLocalStack(rehearse);
}
