// Default: a real fallback draft must be refused. --road: genuine reviewed
// road fixture only; fail, never synthesize a successful optimizer response.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';
import { checkBrowserExports } from './first-fleet-exports.mjs';
import { importAndRead, signIn } from './rehearse-first-fleet-import.mjs';
import { proveDriverStop, setupPeopleAndVehicle, signedApi } from './rehearse-first-fleet-driver.mjs';
import { validateRoutingProvenance } from './staging-smoke-contracts.mjs';

const uuid = value => { assert.match(value, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i); return value; };
const sameIds = (actual, expected) => assert.deepEqual([...new Set(actual.map(uuid))].sort(), [...new Set(expected.map(uuid))].sort());
const utc = value => assert.ok(typeof value === 'string' && Number.isFinite(Date.parse(value)), 'Expected a recorded operational timestamp');
const serviceDay = '2030-01-02';
const shiftStart = '2030-01-02T14:30:00.000Z'; // 08:30 Central, not the 08:00 default
const shiftEnd = '2030-01-02T22:00:00.000Z';
const appointmentStart = Date.parse('2030-01-02T15:00:00.000Z'); // unchanged CSV: 09:00–15:00 Central
const appointmentEnd = Date.parse('2030-01-02T21:00:00.000Z');

// The HTTP envelope moves a controller's first array to data.items. Name it
// only at an endpoint whose first collection is known; never invent rows.
export function readCollection(record, key) {
  const found = record[key] ?? record.items;
  assert.ok(Array.isArray(found), 'Expected endpoint collection: ' + key);
  if (record[key] == null) assert.equal(record.total, found.length);
  return { ...record, [key]: found };
}

async function request(page, api, method, path, body) {
  const origin = new URL(api);
  assert.ok(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port && origin.origin === api);
  assert.match(path, /^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/);
  return page.evaluate(async ({ api, method, path, body }) => {
    const response = await fetch(api + '/api/' + path, { method, redirect: 'error',
      headers: { Authorization: 'Bearer ' + localStorage.getItem('authToken'), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(65_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const envelope = await response.json();
    return { status: response.status, data: envelope.data, message: envelope.error?.message };
  }, { api, method, path, body });
}

export function assertOfflineRefusal(draft, readiness, rejection) {
  assert.equal(readiness?.routePlanId, uuid(draft.routePlan.id));
  assert.ok(draft.routePlan.warnings.some(w => w?.type === 'OPTIMIZER_FALLBACK'));
  assert.equal(readiness.ready, false);
  const expected = ['OPTIMIZER_INPUT_DEGRADED', 'OPTIMIZER_PROVENANCE_UNVERIFIED'];
  assert.deepEqual(readiness.blockingBlockers.map(b => b.code).sort(), expected,
    'A non-road blocker would mask whether this synthetic work is otherwise eligible');
  assert.equal(readiness.summary.acceptedRiskCount, 0);
  for (const code of expected) {
    const row = readiness.blockingBlockers.find(b => b.code === code);
    assert.ok(row && row.canAcceptRisk === false && !row.acceptedDecision, 'Missing non-overridable ' + code);
  }
  assert.equal(rejection.status, 400);
  assert.match(String(rejection.message), /Route plan is not ready to publish/i);
}

export function assertRoadReady(draft, readiness) {
  assert.equal(readiness?.routePlanId, uuid(draft.routePlan.id));
  assert.equal(readiness.ready, true, 'Planner refused: ' + (readiness.blockingBlockers || []).map(b => b.code).join(', '));
  assert.deepEqual(readiness.blockingBlockers, []);
  assert.deepEqual(readiness.blockers, []);
  assert.equal(readiness.summary.acceptedRiskCount, 0, 'No risk decisions are permitted in this rehearsal');
  assert.equal(readiness.summary.blockingCount, 0);
  assert.deepEqual(readiness.decisions, []);
  const evidence = draft.routePlan.warnings.filter(w => w?.type === 'OPTIMIZER_PROVENANCE');
  assert.equal(evidence.length, 1, 'Expected exactly one retained optimizer proof');
  assert.equal(draft.routePlan.warnings.some(w => ['OPTIMIZER_FALLBACK', 'OPTIMIZER_DEGRADED_MATRIX'].includes(w?.type)), false);
  const proof = evidence[0];
  assert.deepEqual(validateRoutingProvenance({ solver: proof.solver, solver_version: proof.solverVersion,
    matrix_provider: proof.matrixProvider, matrix_mode: proof.matrixMode, fallback_used: proof.fallbackUsed,
    coordinate_coverage_percent: proof.coordinateCoveragePercent, location_count: proof.locationCount,
    solve_duration_ms: proof.solveDurationMs }), [], 'Draft must retain genuine road-network evidence');
  assert.equal(proof.matrixProvider, 'private-kc-osrm-ch', 'Expected the reviewed Kansas City OSRM provider label');
  return proof;
}

function assertPlan(view, ids, organizationId) {
  assert.equal(view.ok, true); uuid(view.routePlan.id);
  assert.equal(view.routePlan.organizationId, organizationId);
  assert.equal(view.routePlan.serviceDate, '2030-01-02');
  assert.equal(view.groups.length, 1); uuid(view.groups[0].id);
  sameIds(view.stops.map(s => s.jobId), ids);
  assert.ok(view.stops.every(s => s.routePlanGroupId === view.groups[0].id));
}

function assertNoOperationalEffects(checkDb) {
  for (const table of ['routes', 'route_versions', 'route_assignments', 'route_run_stops']) {
    assert.equal(checkDb('SELECT count(*) FROM ' + table), '0', 'Unexpected operational rows: ' + table);
  }
  assert.equal(checkDb("SELECT count(*) FROM jobs WHERE assigned_route_id IS NOT NULL OR status NOT IN ('pending','unscheduled')"), '0');
  assert.equal(checkDb('SELECT count(*) FROM jobs'), '2');
}

async function observeBlockedPlanner(page, api, planId) {
  const url = api + '/api/route-plans/' + uuid(planId);
  let published = 0;
  let renderError;
  const boundary = event => {
    if (event.type() === 'error' && event.text().startsWith('Trovan UI boundary caught an error')) {
      renderError = event.text().split('\n').slice(0, 4).join('\n');
    }
  };
  const watch = req => { if (req.method() === 'POST' && req.url() === url + '/publish') published++; };
  page.on('request', watch); page.on('console', boundary);
  try {
    // Reload discards the page query cache; both reads hit the real API.
    for (const navigate of [() => page.goto('/routing?serviceDate=2030-01-02'), () => page.reload()]) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === url + '/publish-readiness' && r.request().method() === 'GET', { timeout: 18000 }), navigate(),
      ]);
      assert.equal(response.status(), 200);
      const wire = (await response.json()).data;
      assert.equal(wire.routePlanId, planId); assert.equal(wire.ready, false);
      await expect(page.getByTestId('routing-publish-readiness-alert')).toBeVisible();
    }
    await page.getByTestId('routing-publish-button').press('Enter');
    const alert = page.getByTestId('routing-publish-readiness-alert');
    await expect(alert.getByText('OPTIMIZER INPUT DEGRADED', { exact: true })).toBeVisible();
    await expect(alert.getByText('OPTIMIZER PROVENANCE UNVERIFIED', { exact: true })).toBeVisible();
    await expect(alert.getByText('Required fix', { exact: true }).first()).toBeVisible();
    await expect(page.getByTestId('routing-publish-summary-dialog')).toHaveCount(0);
    assert.equal(published, 0, 'Reviewing a degraded draft must not send an operational publish');
    if (process.env.FLEET_EVIDENCE_DIR) {
      const dir = mkdtempSync(join(process.env.FLEET_EVIDENCE_DIR, 'planning-refusal-'));
      await alert.screenshot({ path: join(dir, 'desktop-planner-required-fixes.png'), animations: 'disabled' });
    }
    console.log('PASS dispatcher routing page reloaded the persisted draft and fresh readiness; keyboard review showed both required road fixes without opening publish confirmation or sending a publish.');
  } catch (error) { if (renderError) throw new Error(renderError, { cause: error }); throw error; }
  finally { page.off('request', watch); page.off('console', boundary); }
}

// Only observe the live application's request. Never submit the action for the UI.
async function pressAndRead(page, api, path, control) {
  const endpoint = api + '/api/' + path;
  await expect(control).toBeVisible({ timeout: 18000 });
  await expect(control).toBeEnabled({ timeout: 18000 });
  await control.focus();
  await expect(control).toBeFocused();
  const action = path.split('/').at(-1);
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST', { timeout: 65000 }),
    page.waitForRequest(r => r.url() === endpoint && r.method() === 'POST', { timeout: 18000 })
      .then(() => console.log('Browser POST requested: ' + action)),
    page.keyboard.press('Enter'),
  ]);
  assert.ok([200, 201].includes(response.status()), action + ' refused: HTTP ' + response.status());
  const { data } = await response.json();
  assert.ok(data && data.ok !== false, 'Missing confirmation for ' + action);
  console.log('Browser POST confirmed: ' + action);
  return data;
}

async function solveFromWorkspace(page, api, originalPlan) {
  // A visible Optimize button alone does not identify the persisted draft.
  const [check] = await Promise.all([
    page.waitForResponse(r => r.url() === api + '/api/' + originalPlan + '/publish-readiness'
      && r.request().method() === 'GET', { timeout: 18000 }),
    page.goto('/routing?serviceDate=' + serviceDay),
  ]);
  assert.equal(check.status(), 200);
  const { data } = await check.json();
  assert.equal(data.routePlanId, originalPlan.split('/')[1]);
  assert.equal(data.ready, false, 'Original draft must still require a new solve after cargo changes');
  console.log('PASS browser loaded the exact original blocked draft before reoptimization.');
  return pressAndRead(page, api, originalPlan + '/reoptimize', page.getByTestId('routing-optimize-routes-button'));
}

async function publishFromWorkspace(page, api, plan) {
  // Reopen the persisted draft, not just the previous mutation's response.
  const [check] = await Promise.all([
    page.waitForResponse(r => r.url() === api + '/api/' + plan + '/publish-readiness' && r.request().method() === 'GET'),
    page.reload(),
  ]);
  assert.equal(check.status(), 200);
  const { data } = await check.json();
  assert.equal(data.routePlanId, plan.split('/')[1]);
  assert.equal(data.ready, true);
  const publish = page.getByTestId('routing-publish-button');
  await expect(publish).toHaveText('Publish plan', { timeout: 18000 });
  await publish.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Publish route plan' });
  const result = await pressAndRead(page, api, plan + '/publish',
    dialog.getByRole('button', { name: 'Confirm publish' }));
  await expect(dialog).toBeHidden();
  return result;
}

async function sendFromBoard(page, api, id) {
  await page.goto('/dispatch');
  const lane = page.getByTestId('dispatch-route-card-' + id);
  const select = lane.getByRole('button', { name: /^Select / });
  await expect(select).toBeVisible({ timeout: 18000 });
  if (await select.getAttribute('aria-expanded') !== 'true') await select.press('Enter');
  const sent = await pressAndRead(page, api, 'route-runs/' + id + '/dispatch',
    lane.getByRole('button', { name: 'Dispatch', exact: true }));
  await lane.getByRole('link', { name: 'View route', exact: true }).press('Enter');
  await expect(page).toHaveURL(url => url.pathname === '/route-runs/' + id);
  return sent;
}

export function assertSentNotStarted(route, id) {
  assert.equal(route.id, uuid(id));
  utc(route.dispatchedAt);
  assert.ok(route.actualStart == null, 'Sending must not record a route start');
  assert.notEqual(route.status, 'in_progress');
}

async function correctAndReplan({ browser, stack, reader, ok, call, ids, view }) {
  const prior = 'route-plans/' + uuid(view.routePlan.id);
  assertRoadReady(view, readCollection(await ok('GET', prior + '/publish-readiness'), 'blockers'));
  const corrections = {};
  for (const [index, id] of ids.entries()) {
    const path = 'jobs/' + uuid(id);
    const job = (await ok('GET', path)).job;
    const oldStop = view.stops.find(stop => stop.jobId === id);
    const original = { source: uuid(oldStop.jobStopId), address: job.deliveryAddress, pin: job.deliveryLocation };
    const pin = index === 0 ? { lat: 39.1066, lng: -94.5706 } : { lat: 39.0842, lng: -94.5851 };
    const address = index === 0 ? 'Corrected test dock, Kansas City, MO' : original.address;
    assert.notDeepEqual(pin, original.pin);
    const updated = (await ok('PATCH', path, {
      expectedRevision: job.revision, deliveryLocation: pin, ...(index === 0 ? { deliveryAddress: address } : {}),
    })).job;
    assert.deepEqual(updated.deliveryLocation, pin);
    assert.equal(updated.deliveryAddress, address);
    assert.equal(updated.cargoVerified, true);
    if (index === 0) {
      assert.equal(updated.signaturePolicy ?? null, null);
      await ok('POST', path + '/signature-policy', { expectedRevision: updated.revision, delivery: true });
    } else {
      assert.deepEqual(updated.signaturePolicy, job.signaturePolicy);
    }
    const policy = (await ok('GET', path)).job.signaturePolicy;
    assert.equal(policy.delivery, index === 0);
    assert.equal(uuid(policy.id) === uuid(job.signaturePolicy.id), index !== 0);
    corrections[id] = { original, current: { address, pin }, policy };
  }
  const stale = await ok('GET', prior + '/publish-readiness');
  assert.equal(stale.ready, false);
  for (const [index, code] of ['SIGNATURE_REVIEW_REQUIRED', 'STOP_REOPTIMIZATION_REQUIRED'].entries()) {
    assert.ok(stale.blockingBlockers.some(b => b.jobId === ids[index] && b.code === code && b.canAcceptRisk === false), code);
  }
  assert.equal((await call('POST', prior + '/publish', {})).status, 400);
  assertNoOperationalEffects(stack.checkDb);
  console.log('PASS stale publication refused for separate address and pin corrections; no operational writes.');

  const page = reader.page;
  for (let round = 0; round < 2; round++) {
    const path = 'route-plans/' + uuid(view.routePlan.id);
    const solved = round === 0
      ? await solveFromWorkspace(page, stack.api, path)
      : await pressAndRead(page, stack.api, path + '/reoptimize', page.getByTestId('routing-optimize-routes-button'));
    view = readCollection(solved, 'groups');
    assertPlan(view, ids, reader.organizationId);
    assert.equal(view.stops.length, ids.length);
    for (const stop of view.stops) {
      const { original, current } = corrections[stop.jobId];
      const source = uuid(stop.jobStopId);
      assert.notEqual(source, original.source);
      if (round === 0) current.source = source;
      else assert.equal(source, current.source, 'Second solve duplicated a corrected destination');
    }
    const ready = await ok('GET', 'route-plans/' + uuid(view.routePlan.id) + '/publish-readiness');
    assertRoadReady(view, readCollection(ready, 'blockers'));
  }
  console.log('PASS two road solves kept one new source per job and retired both stale sources.');
  const planner = await signIn(browser, stack);
  try {
    assert.notEqual(planner.sessionId, reader.sessionId);
    assert.equal(planner.organizationId, reader.organizationId);
    const saved = readCollection(await signedApi(planner.page, stack.api, 'route-plans/' + uuid(view.routePlan.id)), 'groups');
    assertPlan(saved, ids, reader.organizationId);
    assert.equal(saved.stops.length, ids.length);
    for (const stop of saved.stops) {
      const { current, policy } = corrections[stop.jobId];
      const { job } = await signedApi(planner.page, stack.api, 'jobs/' + uuid(stop.jobId));
      assert.equal(job.id, stop.jobId);
      assert.equal(stop.jobStopId, current.source);
      assert.deepEqual(job.deliveryLocation, current.pin);
      assert.equal(job.deliveryAddress, current.address);
      assert.deepEqual(job.signaturePolicy, policy);
      assert.equal(stack.checkDb(`SELECT count(*) FROM job_stops s JOIN jobs j ON j.id=s.job_id
        WHERE s.id='${uuid(current.source)}' AND j.id='${uuid(job.id)}' AND s.superseded_at IS NULL
        AND s.location::jsonb=j.delivery_location::jsonb AND s.address=j.delivery_address`), '1');
    }
    console.log('PASS new planner session and current source rows matched the corrected pins, addresses and policies.');
    return { view: saved, corrections };
  } finally { await planner.context.close(); }
}

export async function runPlanningJourney(stack, road, { browserActions = false, correctStops = false } = {}) {
  assert.ok(!correctStops || browserActions, 'Corrections require browser handoff');
  assert.ok(!browserActions || road, 'Browser handoff requires the local road fixture');
  const browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  try {
    const { reader, ids } = await importAndRead(browser, stack, { downloadTemplate: true });
    const { driver, vehicle } = await setupPeopleAndVehicle(stack, reader, { planningReady: true });
    const call = (method, path, body) => request(reader.page, stack.api, method, path, body);
    async function ok(method, path, body) {
      const result = await call(method, path, body);
      assert.ok([200, 201].includes(result.status) && result.data && result.data.ok !== false,
        method + ' ' + path + ': ' + result.status + ' ' + (result.message || ''));
      return result.data;
    }
    const { depot } = await ok('POST', 'depots', { organizationId: reader.organizationId,
      name: 'Synthetic KC route rehearsal', address: 'Synthetic Kansas City depot',
      location: { lat: 39.0997, lng: -94.5786 }, isPrimary: true });
    // This isolated organization's local-login bootstrap has no timezone setter.
    // Configure only its profile, then use the authenticated API to verify the
    // profile and create the real scheduled shift. Never change the imported jobs.
    stack.checkDb("UPDATE organizations SET service_timezone='America/Chicago' WHERE id='" + uuid(reader.organizationId) + "'");
    const { organization } = await ok('GET', 'organizations/current');
    assert.equal(organization.id, reader.organizationId);
    assert.equal(organization.serviceTimezone, 'America/Chicago');
    const createdShift = await ok('POST', 'shifts', { driverId:driver, vehicleId:vehicle,
      shiftDate:serviceDay, scheduledStart:shiftStart, scheduledEnd:shiftEnd });
    const shift = await ok('GET', 'shifts/' + uuid(createdShift.id));
    assert.equal(shift.status, 'scheduled'); assert.equal(shift.driverId, driver); assert.equal(shift.vehicleId, vehicle);
    assert.equal(Date.parse(shift.scheduledStart), Date.parse(shiftStart));
    assert.equal(Date.parse(shift.scheduledEnd), Date.parse(shiftEnd));
    const input = { serviceDate: serviceDay, objective: 'distance', jobIds: ids, vehicleIds: [vehicle], depotId: uuid(depot.id) };
    console.log('SETUP unchanged CSV job IDs: ' + ids.join(', ') + '; persisted America/Chicago fleet with scheduled driver/vehicle shift 08:30–16:00 Central.');
    // Imported measurements are not an operator decision. Exercise both real confirmation
    // paths before asking the optimizer to use this load; never manufacture a receipt or route.
    const draftOnly = readCollection(await ok('POST', 'route-plans/generate-draft', input), 'groups');
    const originalPlan = 'route-plans/' + uuid(draftOnly.routePlan.id);
    const before = await ok('GET', originalPlan + '/publish-readiness');
    for (const jobId of ids) assert.ok(before.blockingBlockers.some(b => b.code === 'CARGO_CONFIRMATION_REQUIRED' && b.jobId === jobId && b.canAcceptRisk === false));
    assert.equal((await call('POST', originalPlan + '/publish', {})).status, 400);
    assertNoOperationalEffects(stack.checkDb);
    const pending = await Promise.all(ids.map(async id => (await ok('GET', 'jobs/' + id)).job));
    assert.ok(pending.every(j => j.cargoVerified === false));
    const page = reader.page;
    const captureDir = process.env.FLEET_EVIDENCE_DIR && mkdtempSync(join(process.env.FLEET_EVIDENCE_DIR,'cargo-'));
    const chooseSignature = async (id, required) => {
      const before = (await ok('GET', 'jobs/' + id)).job;
      assert.equal(before.signaturePolicy ?? null, null);
      const malformed = await call('POST', 'jobs/' + id + '/signature-policy',
        { expectedRevision: before.revision, delivery: 'false' });
      assert.equal(malformed.status, 400);
      const section = page.getByRole('region', { name: 'Stop signatures' });
      await section.getByLabel('Delivery signature').selectOption(String(required));
      await section.getByRole('button', { name: 'Save signature requirements' }).press('Enter');
      await expect(section.getByRole('status')).toContainText('Signature requirements verified.');
      if (captureDir) await section.screenshot({path: join(captureDir, 'signature-' + required + '.png')});
      const changed = await call('POST', 'jobs/' + id + '/signature-policy',
        { expectedRevision: before.revision, delivery: !required });
      assert.equal(changed.status, 409);
    };
    await page.getByRole('button', {name:'View job ' + ids[0],exact:true}).first().click();
    const panel = page.getByRole('region',{name:'Cargo confirmation'});
    await panel.getByRole('button',{name:'Enter measured cargo'}).click();
    async function fillPallet(weight) {
      for (const [name,value] of [['Number of pallets','1'],['Length per pallet (in)','36'],['Width per pallet (in)','32'],['Height per pallet (in)','18'],['Weight per pallet (lb)',weight]]) {
        await panel.getByRole('spinbutton',{name}).fill(value);
      }
      await panel.getByRole('combobox',{name:'Stacking'}).click();
      await page.getByRole('option',{name:'Do not stack'}).click();
    }
    await fillPallet('70');
    await panel.getByRole('button',{name:'Confirm measured cargo'}).press('Enter');
    await expect(panel).toContainText('Confirmed cargo was read back from Jobs');
    if (captureDir) await panel.screenshot({path:join(captureDir,'confirmed-measured.png'),animations:'disabled'});
    await chooseSignature(ids[0], true);
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'View job '+ids[1],exact:true}).first().click();
    await panel.getByRole('button',{name:'Use an approved fleet profile'}).click();
    await panel.getByRole('button',{name:'Create a fleet profile'}).click();
    await panel.getByRole('textbox',{name:'Fleet profile name'}).fill('Synthetic single pallet');
    await fillPallet('80');
    await panel.getByRole('button',{name:'Approve fleet profile'}).press('Enter');
    await expect(panel).toContainText('Confirm separately to use it for this job');
    assert.equal((await ok('GET','jobs/'+ids[1])).job.cargoVerified,false);
    const [profile] = readCollection(await ok('GET','jobs/cargo-profiles'),'profiles').profiles;
    const confirm = 'jobs/' + ids[1] + '/confirm-cargo';
    const decision = {source:'fleet_profile',profileId:uuid(profile.id),expectedRevision:pending[1].revision};
    await panel.getByRole('button',{name:'Confirm cargo from profile'}).press('Enter');
    await expect(panel).toContainText('Confirmed cargo was read back from Jobs');
    if (captureDir) await panel.screenshot({path:join(captureDir,'confirmed-profile.png'),animations:'disabled'});
    await chooseSignature(ids[1], false);
    await page.keyboard.press('Escape');
    assert.equal((await call('POST',confirm,decision)).status,409);
    const fresh = await signIn(browser,stack);
    try {
      assert.notEqual(fresh.sessionId,reader.sessionId);
      for (const id of ids) {
        const row = await request(fresh.page,stack.api,'GET','jobs/'+id);
        assert.equal(row.status,200); assert.equal(row.data.job.cargoVerified,true);
        assert.equal(row.data.job.signaturePolicy.delivery, id === ids[0]);
        assert.equal(row.data.job.assignedRouteId ?? null,null);
      }
    } finally { await fresh.context.close(); }
    assert.equal(stack.checkDb("SELECT count(*) FROM audit_logs WHERE action='cargo.confirmed'"),'2');
    assert.equal(stack.checkDb("SELECT count(*) FROM audit_logs WHERE action='job.signature-policy.confirmed' AND actor_id IS NOT NULL"),'2');
    console.log('PASS unconfirmed imports stayed draft-only; measured cargo confirmed by keyboard, fleet profile applied separately, stale retry rejected and both decisions read back after a new sign-in.');
    let view = readCollection(browserActions
      ? await solveFromWorkspace(page, stack.api, originalPlan)
      : await ok('POST', 'route-plans/generate-draft', input), 'groups');
    assertPlan(view, ids, reader.organizationId);
    const group = view.groups[0];
    if (group.driverId !== driver || group.vehicleId !== vehicle) {
      assert.ok(!browserActions, 'Browser rehearsal requires the scheduled pair; no API reassignment fallback');
      await ok('PATCH', 'route-plans/' + view.routePlan.id + '/groups/' + group.id, { driverId: driver, vehicleId: vehicle });
      // An assignment edit invalidates retained optimizer evidence. Reoptimize
      // and use the actual returned plan ID (which need not match the old one).
      view = readCollection(await ok('POST', 'route-plans/' + view.routePlan.id + '/reoptimize', {}), 'groups');
      assertPlan(view, ids, reader.organizationId);
    }
    let corrections;
    if (correctStops) {
      ({ view, corrections } = await correctAndReplan({ browser, stack, reader, ok, call, ids, view }));
    }
    const plan = 'route-plans/' + uuid(view.routePlan.id);
    view = readCollection(await ok('GET', plan), 'groups');
    assertPlan(view, ids, reader.organizationId); assert.equal(view.groups[0].driverId, driver); assert.equal(view.groups[0].vehicleId, vehicle);
    const readiness = readCollection(await ok('GET', plan + '/publish-readiness'), 'blockers');
    if (!road) {
      assertOfflineRefusal(view, readiness, await call('POST', plan + '/publish', {}));
      const saved = readCollection(await ok('GET', plan), 'groups');
      assertPlan(saved, ids, reader.organizationId);
      assert.notEqual(saved.routePlan.status, 'PUBLISHED'); assert.ok(!saved.routePlan.publishedAt);
      await observeBlockedPlanner(reader.page, stack.api, view.routePlan.id);
      assertNoOperationalEffects(stack.checkDb);
      const id = uuid(ids[0]);
      const original = stack.checkDb("SELECT weight FROM jobs WHERE id='"+id+"'");
      assert.match(original,/^\d+(?:\.\d+)?$/);
      stack.checkDb("UPDATE jobs SET weight=weight+1 WHERE id='"+id+"'; UPDATE jobs SET weight="+original+" WHERE id='"+id+"'");
      assert.equal((await ok('GET','jobs/'+id)).job.cargoVerified,false);
      const revised = await ok('GET',plan+'/publish-readiness');
      assert.ok(revised.blockingBlockers.some(b => b.code==='CARGO_CONFIRMATION_REQUIRED' && !b.canAcceptRisk));
      console.log('PASS a later cargo edit followed by reverting the value did not revive the old confirmation.');
      console.log('PASS real planning API retained both imported jobs in a fallback draft; readiness had both non-overridable optimizer blockers; publish returned 400; zero operational routes, assignments, versions, run stops or assigned jobs.');
      return;
    }
    const evidence = assertRoadReady(view, readiness);
    const published = readCollection(browserActions
      ? await publishFromWorkspace(page, stack.api, plan)
      : await ok('POST', plan + '/publish', {}), 'routeRuns');
    assert.equal(published.routePlan.id, view.routePlan.id); assert.equal(published.routePlan.status, 'PUBLISHED');
    utc(published.routePlan.publishedAt); assert.equal(published.routeRuns.length, 1);
    const route = published.routeRuns[0], id = uuid(route.id);
    assert.equal(route.driverId, driver); assert.equal(route.vehicleId, vehicle);
    assert.equal(Date.parse(route.plannedStart), Date.parse(shiftStart), 'Published departure must be the chosen shift start, not UTC 08:00 or the appointment start');
    assert.equal(route.routeData.routePlanId, view.routePlan.id); assert.deepEqual(route.routeData.optimizer_provenance, evidence);
    assert.equal(route.status, 'assigned'); assert.equal(route.workflowStatus, 'ready_for_dispatch'); sameIds(route.jobIds, ids);
    assert.equal(stack.checkDb("SELECT count(*) FROM jobs WHERE assigned_route_id='" + id + "' AND status='scheduled'"), String(ids.length));
    const dispatched = browserActions
      ? await sendFromBoard(page, stack.api, id)
      : await ok('POST', 'route-runs/' + id + '/dispatch', {});
    assertSentNotStarted(dispatched.routeRun, id);
    assertSentNotStarted((await ok('GET', 'route-runs/' + id)).routeRun, id);
    const started = browserActions
      ? await pressAndRead(page, stack.api, 'route-runs/' + id + '/start', page.getByTestId('route-run-start-button'))
      : await ok('POST', 'route-runs/' + id + '/start', {});
    assert.equal(started.routeRun.id, id); assert.equal(started.routeRun.status, 'in_progress'); utc(started.routeRun.actualStart);
    const detail = await ok('GET', 'route-runs/' + id);
    utc(detail.routeRun.dispatchedAt); utc(detail.routeRun.actualStart); sameIds(detail.stops.map(s => s.jobId), ids);
    assert.equal(Date.parse(detail.routeRun.plannedStart), Date.parse(shiftStart));
    const actual = Date.parse(detail.routeRun.actualStart);
    assert.equal(actual, Date.parse(started.routeRun.actualStart));
    assert.ok(actual >= Date.parse(shiftStart) && actual < Date.parse(shiftStart) + 15 * 60_000);
    const seconds = route.routeData.solvedDurationSeconds;
    assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && actual + seconds * 1000 <= Date.parse(shiftEnd));
    console.log('PASS disposable 2030 route-event clock only: persisted start plus solved return fits the original Chicago shift. Session clocks unchanged.');
    const ordered = [...detail.stops].sort((a, b) => a.stopSequence - b.stopSequence);
    assert.equal(ordered.length, ids.length);
    let previousEta;
    for (const stop of ordered) {
      const eta = Date.parse(stop.plannedArrival);
      assert.ok(eta >= appointmentStart && eta <= appointmentEnd && eta >= Date.parse(shiftStart) && eta < Date.parse(shiftEnd),
        'Road ETA must fit the original CSV appointment and scheduled shift');
      if (previousEta !== undefined) assert.ok(eta > previousEta + 8 * 60_000,
        'The second ETA must include service and nonzero travel, not repeat the first appointment start');
      previousEta = eta;
    }
    console.log('PASS canonical planning API returned verified road-network evidence for the imported jobs; published, dispatched and started one matching driver route.');
    const early = await call('POST', 'route-runs/' + id + '/complete', {});
    assert.ok([400, 409].includes(early.status), 'Route cannot be closed before service');
    await reader.context.close();
    const receipts = [];
    for (const stop of ordered) {
      assert.equal(stop.proofRequired, stop.jobId === ids[0]);
      const receipt = await proveDriverStop(stack, browser, { route: id, job: uuid(stop.jobId), stop: uuid(stop.id),
        signatureRequired: stop.jobId === ids[0], checkGlassRule: false,
        expectedPin: corrections?.[stop.jobId].current.pin });
      receipts.push({ ...receipt, plannedArrival: stop.plannedArrival });
      console.log('SAME_JOB_RECEIPT ' + JSON.stringify(receipts.at(-1)));
    }
    sameIds(receipts.map(r => r.jobId), ids);
    assert.equal(new Set(receipts.flatMap(r => r.files.map(f => f.sha256))).size, ids.length * 2);
    const finisher = await signIn(browser, stack);
    if (browserActions) await finisher.page.goto('/route-runs/' + id);
    const completed = browserActions
      ? await pressAndRead(finisher.page, stack.api, 'route-runs/' + id + '/complete', finisher.page.getByTestId('route-run-complete-button'))
      : await signedApi(finisher.page, stack.api, 'route-runs/' + id + '/complete', {});
    assert.equal(completed.routeRun.id, id);
    assert.equal(completed.routeRun.status,'completed');
    await finisher.context.close();
    const after = await signIn(browser, stack);
    assert.notEqual(after.sessionId, finisher.sessionId);
    assert.equal(after.organizationId, reader.organizationId);
    const closed = await signedApi(after.page, stack.api, 'route-runs/' + id);
    assert.equal(closed.routeRun.status, 'completed');
    assert.ok(Date.parse(closed.routeRun.completedAt) >= actual);
    sameIds(closed.routeRun.jobIds, ids);
    for (const { jobId, stopId } of receipts) {
      const stop = closed.stops.find(s => s.id === stopId && s.jobId === jobId);
      assert.equal(stop.status, 'SERVICED');
      assert.equal(stop.proofRequired, jobId === ids[0]);
      assert.deepEqual(closed.proofArtifacts.filter(p => p.routeRunStopId === stopId).map(p => p.type).sort(),
        jobId === ids[0] ? ['BOL', 'DOCUMENT', 'SIGNATURE'] : ['BOL', 'DOCUMENT']);
    }
    for (const jobId of ids) {
      const result = await signedApi(after.page, stack.api, 'jobs/' + jobId);
      assert.equal(result.job.id, jobId);
      assert.equal(result.job.status, 'completed');
      assert.equal(result.job.assignedRouteId, id);
    }
    if (browserActions) await checkBrowserExports(after.page, { jobIds: ids, visits: receipts });
    await after.context.close();
    console.log('PASS route closure and both original completed jobs read back in a new dispatcher session.');
    // As in the shared-browser rehearsal, local-config creates new accounts in
    // "default". Reserve A's slug first, without changing jobs or memberships.
    assert.equal(stack.checkDb("WITH renamed AS (UPDATE organizations SET slug='signature-fleet-a' WHERE id='" +
      uuid(reader.organizationId) + "' AND slug='default' RETURNING id) SELECT count(*) FROM renamed"), '1');
    await stack.useActor('secondOwner');
    const foreign = await signIn(browser, { ...stack, ownerEmail: stack.secondOwnerEmail });
    try {
      assert.notEqual(foreign.organizationId, reader.organizationId);
      if (browserActions) {
        const { job } = await signedApi(foreign.page, stack.api, 'jobs', {
          customerName: 'Synthetic control fleet', deliveryAddress: 'Local synthetic control',
          deliveryLocation: { lat: 39.1, lng: -94.6 },
        });
        await checkBrowserExports(foreign.page, {
          jobIds: [uuid(job.id)], visits: [], forbidden: [id, ...ids, ...receipts.map(r => r.stopId)],
        });
      }
      for (const jobId of ids) {
        const rejected = await request(foreign.page, stack.api, 'POST', 'jobs/' + jobId + '/signature-policy',
          { expectedRevision: 1, delivery: false });
        assert.equal(rejected.status, 404);
      }
      assert.equal((await request(foreign.page, stack.api, 'GET', 'route-runs/' + id)).status, 404);
      assert.equal(stack.checkDb("SELECT count(*) FROM audit_logs WHERE action='job.signature-policy.confirmed'"), correctStops ? '3' : '2');
      console.log('PASS independent fleet could neither read the route nor change either signature requirement.');
    } finally { await foreign.context.close(); }
    // Undo only the bootstrap slug reservation, before a fresh dispatcher
    // signs in to back up A. Never move a membership or change job ownership.
    assert.equal(stack.checkDb(`BEGIN;
      UPDATE organizations SET slug='signature-fleet-b'
        WHERE id='${uuid(foreign.organizationId)}' AND slug='default';
      UPDATE organizations SET slug='default'
        WHERE id='${uuid(reader.organizationId)}' AND slug='signature-fleet-a';
      COMMIT;`), 'BEGIN\nUPDATE 1\nUPDATE 1\nCOMMIT');
    if (process.env.FLEET_EVIDENCE_DIR) {
      const dir = mkdtempSync(join(process.env.FLEET_EVIDENCE_DIR, 'same-job-'));
      const sources = corrections && ids.map(jobId => ({
        jobId, retired: corrections[jobId].original.source, active: corrections[jobId].current.source,
      }));
      writeFileSync(join(dir, 'receipts.json'), JSON.stringify({source:'unchanged-customer-download', serviceDay, sources,
        timezone:organization.serviceTimezone, scheduledStart:shiftStart, scheduledEnd:shiftEnd,
        publishedStart:route.plannedStart, eventClock:'isolated-local-simulation', actualStart:closed.routeRun.actualStart,
        completedAt:closed.routeRun.completedAt, solvedDurationSeconds:seconds, importedJobIds:ids, receipts}, null, 2) + '\n', {mode:0o600, flag:'wx'});
    }
    return { organizationId: reader.organizationId, routeId: id, receipts, corrections };
  } finally { await browser.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || (args.length === 1 && ['--road', '--candidate-road'].includes(args[0])), 'Usage: rehearse-first-fleet-planning.mjs [--road | --candidate-road]');
  const reviewedRoad = args.length === 1;
  await withFirstFleetLocalStack(stack => runPlanningJourney(stack, reviewedRoad), { reviewedRoad, candidateOptimizer: args[0] === '--candidate-road' });
}
