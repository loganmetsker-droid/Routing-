import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';
import { signIn } from './rehearse-first-fleet-import.mjs';

const uuid = value => { assert.match(value, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i); return value; };
async function signedRequest(page, api, path, data) {
  const result = await page.evaluate(async ({api, path, data}) => {
    const res = await fetch(api + '/api/' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + localStorage.getItem('authToken'), 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const json = await res.json();
    return res.ok ? { ok: true, value: json.data } : { ok: false, status: res.status, message: json.error?.message };
  }, { api, path, data });
  return result;
}

export async function signedApi(page, api, path, data) {
  const result = await signedRequest(page, api, path, data);
  assert.ok(result.ok, path + ': ' + result.status + ' ' + (result.message || '')); return result.value;
}

export async function setupPeopleAndVehicle(stack, owner, { planningReady = false } = {}) {
  const fleet = await signedApi(owner.page, stack.api, 'vehicles', { make: 'Synthetic', model: 'Stop proof van',
    year: 2025, vehicleType: 'van', fuelType: 'diesel', licensePlate: 'PROOF-LOCAL-1',
    ...(planningReady ? { capacityWeightKg: 500, capacityVolumeM3: 6, routingProfile: { cargo: { maxPalletPositions: 3 } } } :
      { routingProfile: { operatingRules: [{ id: 'synthetic-glass', label: 'Glass handling',
        instruction: 'Do not double-stack glass pallets.', severity: 'hard', active: true }] } }) });
  const person = await signedApi(owner.page, stack.api, 'drivers', { firstName: 'Synthetic', lastName: 'Driver',
    email: stack.driverEmail, phone: '5550100000', licenseNumber: 'SYNTHETIC-ONLY-1',
    licenseExpiryDate: '2035-01-01', employmentStatus: 'active' });
  return { driver: uuid(person.driver.id), vehicle: uuid(fleet.vehicle.id) };
}

// Independent last-mile scenario, NOT a way to create a dispatchable route. No
// optimizer quality flags, published versions, or claimed dispatch evidence are seeded.
async function existingStopFixture(stack, owner) {
  const { driver, vehicle } = await setupPeopleAndVehicle(stack, owner);
  const task = await signedApi(owner.page, stack.api, 'jobs', { customerName: 'Synthetic existing delivery',
    deliveryAddress: 'Fixture drop-off', deliveryLocation: { lat:39.1068, lng:-94.5704 } });
  const job = uuid(task.job.id), route = randomUUID(), stop = randomUUID(), org = uuid(owner.organizationId);
  const earlier = await signedApi(owner.page, stack.api, 'jobs', { customerName: 'Synthetic follow-up',
    deliveryAddress: 'Fixture deferred stop', deliveryLocation: { lat:39.0839, lng:-94.5854 } });
  const openJob = uuid(earlier.job.id), deferredStop = randomUUID();
  stack.checkDb(`BEGIN;
    INSERT INTO routes (id, organization_id, vehicle_id, driver_id, status, workflow_status, job_ids, job_count)
      VALUES ('${route}','${org}','${vehicle}','${driver}','in_progress','in_progress','["${openJob}","${job}"]',2);
    INSERT INTO job_stops (organization_id, job_id, stop_order, address)
      VALUES ('${org}','${job}',1,'Fixture drop-off'), ('${org}','${openJob}',1,'Fixture deferred stop') ON CONFLICT (job_id,stop_order) WHERE superseded_at IS NULL DO NOTHING;
    INSERT INTO route_run_stops (id,organization_id,route_id,job_id,job_stop_id,stop_sequence,proof_required)
      SELECT '${stop}','${org}','${route}','${job}',id,2,true FROM job_stops WHERE organization_id='${org}' AND superseded_at IS NULL AND job_id='${job}' AND stop_order=1;
    INSERT INTO route_run_stops (id,organization_id,route_id,job_id,job_stop_id,stop_sequence,proof_required)
      SELECT '${deferredStop}','${org}','${route}','${openJob}',id,1,false FROM job_stops WHERE organization_id='${org}' AND superseded_at IS NULL AND job_id='${openJob}' AND stop_order=1;
    COMMIT;`);
  assert.equal(stack.checkDb('SELECT count(*) FROM route_versions'), '0', 'Fixture must not manufacture publish evidence');
  const rescheduled = await signedApi(owner.page, stack.api, 'route-run-stops/' + deferredStop + '/reschedule', { reason: 'Synthetic receiver requested follow-up' });
  assert.equal(rescheduled.stop.status, 'RESCHEDULED');
  return { route, stop, job, openJob };
}

export async function proveDriverStop(stack, browser, { route, stop, job, signatureRequired = true, checkGlassRule = true, openJob, expectedPin }) {
  uuid(route); uuid(stop); uuid(job);
  assert.equal(typeof signatureRequired, 'boolean');
  const evidenceDir = process.env.FLEET_EVIDENCE_DIR && mkdtempSync(join(process.env.FLEET_EVIDENCE_DIR, 'driver-proof-'));
  const capture = (page, name) => evidenceDir ? page.screenshot({ path: join(evidenceDir, name + '.png'), animations: 'disabled' }) : undefined;
  await stack.useActor('driver');
  const actor = await signIn(browser, stack, 'driver');
  const page = actor.page;
  await page.setViewportSize({ width: 390, height: 844 });
  const manifest = await signedApi(page, stack.api, 'driver/manifest');
  const assigned = manifest.items.find(r => r.routeRun.id === route);
  assert.ok(assigned?.stops.some(s => s.id === stop && s.jobId === job));
  assert.equal(assigned.nextStop?.id, stop, 'Only the next actionable stop can enter this flow');
  await expect(page.getByText('1 assigned route', { exact: true })).toBeVisible();
  await capture(page, 'mobile-manifest');
  // Fault only the manifest transport, then remove the fault and retry the actual API by keyboard.
  const url = stack.api + '/api/driver/manifest';
  await page.route(url, req => req.abort('failed'));
  await page.reload();
  const alert = page.getByRole('alert').filter({ hasText: 'Couldn’t load assigned routes' });
  await expect(alert).toBeVisible({ timeout: 18000 });
  await capture(page, 'mobile-manifest-retry');
  await expect(page.getByText('No assigned routes', { exact: true })).toHaveCount(0);
  await page.unroute(url);
  await alert.getByRole('button', { name: 'Retry' }).press('Enter');
  await expect(page.getByText('1 assigned route', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: /Start stop flow/i }).first().click();
  if (expectedPin) {
    const link = page.getByRole('link', { name: 'Open map', exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', `https://maps.google.com/?q=${expectedPin.lat},${expectedPin.lng}`);
    console.log('PASS assigned driver map link targets the corrected stop without contacting a map provider.');
  }
  if (checkGlassRule) await expect(page.getByText(/Glass handling: Do not double-stack glass pallets/)).toBeVisible();
  await page.getByRole('button', { name: /^Arrive$/i }).click();
  await expect(page.getByText('Arrival recorded.', { exact: true })).toBeVisible();
  assert.equal(stack.checkDb("SELECT status FROM route_run_stops WHERE id='" + stop + "'"), 'ARRIVED');
  assert.equal((await signedRequest(page, stack.api, 'jobs/' + job + '/signature-policy',
    {expectedRevision: 1, delivery: false})).status, 403);
  if (signatureRequired) {
    await expect(page.getByRole('button', { name: /^Depart$/i })).toHaveCount(0);
    await capture(page, 'mobile-required-signature');
    const point = { x: .2, y: .3 };
    const path = 'route-run-stops/' + stop;
    const waiver = await signedRequest(page, stack.api, path + '/proof-decision',
      { type: 'SIGNATURE', required: false, reason: 'Synthetic waiver' });
    assert.equal(waiver.status, 400);
    for (const strokes of [undefined, [], [[point]], [[point, point]]]) {
      const invalid = await signedRequest(page, stack.api, path + '/proof', {
        type: 'SIGNATURE', uri: 'inline-signature', metadata: { signerName: 'Synthetic Receiver', strokes },
      });
      assert.equal(invalid.status, 400);
      assert.match(invalid.message, /drawn trace/i);
    }
    const missing = await signedRequest(page, stack.api, path + '/serviced', {});
    assert.equal(missing.status, 400);
    assert.match(missing.message, /Signature proof is required/i);
    assert.equal(stack.checkDb("SELECT count(*) FROM proof_artifacts WHERE route_run_stop_id='" + stop + "'"), '0');
    assert.equal(stack.checkDb("SELECT count(*) FROM stop_events WHERE route_run_stop_id='" + stop + "' AND event_type='SERVICED'"), '0');
    assert.equal(stack.checkDb("SELECT status FROM route_run_stops WHERE id='" + stop + "'"), 'ARRIVED');
    console.log('PASS unsigned departure, typed, empty, single and duplicate points refused.');
    await page.getByRole('button', { name: /capture signature/i }).click();
    await page.getByLabel(/signer name/i).fill('Synthetic Receiver');
    const canvas = page.getByLabel(/signature canvas/i); await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox(); assert.ok(box && box.width > 0);
    await page.mouse.move(box.x + box.width * .15, box.y + box.height * .65);
    await page.mouse.down();
    for (const [x,y] of [[.28,.30],[.49,.7],[.72,.4]]) await page.mouse.move(box.x + box.width*x, box.y + box.height*y);
    await page.mouse.up();
    await page.getByRole('button', { name: /accept signature/i }).click();
    await expect(page.getByText('Signature captured.', { exact: true })).toBeVisible();
  }
  const contents = name => '%PDF-1.4\n% Synthetic first fleet proof: ' + job + '/' + stop + '/' + name + '\n%%EOF\n';
  for (const [label, name, feedback] of [[/BOL file/i, 'synthetic-bol.pdf', 'BOL uploaded.'],
    [/Document file/i, 'synthetic-document.pdf', 'Document uploaded.']]) {
    await page.getByLabel(label).setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(contents(name)) });
    await expect(page.getByText(feedback, { exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: /^Depart$/i }).click();
  await expect(page.getByText('Departure recorded.', { exact: true })).toBeVisible();
  assert.equal(stack.checkDb("SELECT status FROM route_run_stops WHERE id='" + stop + "'"), 'SERVICED');
  if (openJob) {
    assert.equal(stack.checkDb("SELECT status FROM jobs WHERE id='" + uuid(openJob) + "'"), 'pending');
    await expect(page.getByRole('heading', { level: 1, name: 'No remaining stops' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Arrive', exact: true })).toHaveCount(0);
    await page.goto('/driver');
    await expect(page.getByRole('link', { name: 'View route' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Start stop flow/ })).toHaveCount(0);
    console.log('PASS rescheduled job remained open and no finished stop was offered for a second arrival.');
  }
  await capture(page, 'mobile-serviced-stop');
  await page.goto('/driver');
  await expect(page.getByRole('link', { name: /Driver Quick Start/ })).toBeVisible();
  const ended = page.waitForResponse(response =>
    response.url() === stack.api + '/api/auth/logout' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
  assert.equal((await ended).status(), 201);
  await expect(page).toHaveURL(/\/login$/);
  assert.equal(await page.evaluate(() => localStorage.getItem('authToken')), null);
  assert.equal(stack.checkDb("SELECT count(*) FROM auth_sessions WHERE id='" + uuid(actor.sessionId) + "' AND revoked_at IS NOT NULL"), '1');
  await page.goBack();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('link', { name: /Driver Quick Start/ })).toHaveCount(0);
  console.log('PASS driver keyboard sign-out revoked the session; Back did not restore the workspace.');
  await actor.context.close();
  console.log('PASS driver-only mobile login, matching manifest, real arrival, ' + (signatureRequired ? 'drawn signature, ' : '') + 'two proof files and serviced stop in PostgreSQL.');

  await stack.useActor('owner');
  const dispatcher = await signIn(browser, stack);
  await dispatcher.page.goto('/route-runs/' + route);
  const detail = await signedApi(dispatcher.page, stack.api, 'route-runs/' + route);
  const index = detail.stops.findIndex(s => s.id === stop && s.jobId === job && s.status === 'SERVICED');
  assert.ok(index >= 0);
  const card = dispatcher.page.getByTestId('route-run-stop-card-' + index);
  await expect(card.getByText('Job ' + detail.stops[index].jobId.slice(0, 8), { exact: true })).toBeVisible();
  await expect(card.getByText('SERVICED', { exact: true }).first()).toBeVisible();
  const proofs = detail.proofArtifacts.filter(row => row.routeRunStopId === stop);
  assert.deepEqual(proofs.map(p => p.type).sort(), signatureRequired ? ['BOL', 'DOCUMENT', 'SIGNATURE'] : ['BOL', 'DOCUMENT']);
  const files = [];
  for (const name of ['synthetic-bol.pdf', 'synthetic-document.pdf']) {
    const downloadBtn = card.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: 'Download proof' });
    await expect(downloadBtn).toBeVisible();
    await downloadBtn.scrollIntoViewIfNeeded();
    if (name === 'synthetic-bol.pdf') await capture(dispatcher.page, 'desktop-dispatcher-proof');
    const got = dispatcher.page.waitForEvent('download', { timeout: 10000 });
    await downloadBtn.press('Enter');
    const download = await got;
    const stream = await download.createReadStream(); const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.equal(download.suggestedFilename(), name);
    const bytes = Buffer.concat(chunks);
    assert.ok(bytes.equals(Buffer.from(contents(name))), 'Dispatcher must download exactly the original file for this individual stop');
    files.push({name, sha256:createHash('sha256').update(bytes).digest('hex')});
  }
  await dispatcher.context.close();
  console.log('PASS fresh dispatcher authenticated, read exact serviced stop and ' + proofs.length + ' proofs, downloaded original synthetic PDF bytes.');
  return { jobId: job, stopId: stop, routeId: route, status: 'SERVICED', signatureRequired,
    signatureCaptured: proofs.some(p => p.type === 'SIGNATURE'), files };
}

async function existingRouteRun(stack) {
  const browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHANNEL ? {channel: process.env.PLAYWRIGHT_CHANNEL} : {}) });
  try {
    const owner = await signIn(browser, stack), ids = await existingStopFixture(stack, owner);
    await owner.context.close();
    console.log('Setup: independent already-in-progress run, one rescheduled and one eligible proof stop; no optimizer or published route version.');
    await proveDriverStop(stack, browser, ids);
  } finally { await browser.close(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await withFirstFleetLocalStack(existingRouteRun);
