import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';
import worker from '../workers/site.mjs';
import { findWebsiteLeadForStaff, closeWebsiteLeadForStaff } from '../workers/website-lead-readback.mjs';
import { websiteIntakeMemory } from './fixtures/website-intake-memory.mjs';
import { matchesStagingLeadDelivery, probeWebsiteLeadIntake } from './staging-website-lead-smoke.mjs';

test('strict smoke hands the public-site origin to the lead acceptance check', () => {
  const smoke = readFileSync(new URL('./staging-smoke.mjs', import.meta.url), 'utf8');
  assert.match(smoke, /await probeWebsiteLeadIntake\(\{\s*frontendUrl,\s*backendUrl,/,
    'A Nest-only POST cannot satisfy the website receipt and staff readback gate');
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const stage = workflow.jobs.promote.steps.find((step) => step.name === 'Run strict staging smoke');
  assert.equal(stage.if, "steps.release_plan.outputs.verify_staging == 'true'");
  assert.equal(stage.env.STAGING_WEBSITE_LEAD_EXERCISE, '${{ vars.STAGING_WEBSITE_LEAD_EXERCISE }}');
  assert.equal(stage.env.STAGING_LEAD_VERIFIED_INBOX, '${{ secrets.STAGING_LEAD_VERIFIED_INBOX }}');
  const preflight = workflow.jobs.promote.steps.find(step => step.name?.startsWith('Require strict staging smoke'));
  for (const step of [preflight, stage]) {
    assert.equal(step.env.LEAD_INTAKE_EMAIL, '${{ secrets.LEAD_INTAKE_EMAIL }}');
    assert.equal(step.env.STAGING_LEAD_VERIFIED_INBOX, '${{ secrets.STAGING_LEAD_VERIFIED_INBOX }}');
  }
  const boundary = workflow.jobs.promote.steps.find(step => step.name === 'Prove frontend artifact separation');
  assert.equal(boundary.env.TROVAN_RELEASE_TARGET, '${{ inputs.target }}');
});

const frontendUrl = 'https://website.staging.example.test';
const backendUrl = 'https://api.staging.example.test';
const messageId = 'abca127a-a111-440b-9110-d9be114d2770';
const unrelatedId = 'ca71d398-d0d9-46ca-8b16-2750627cf237';
const inbox = 'inbox@example.test';

function harness(t, { staffStore = 'linked', mailAccepted = true, legacyReceipt = false, wrongDuplicate = false,
  workerSettings = {}, staleHealth = false, drift = false } = {}) {
  let lead;
  const { db, binding } = websiteIntakeMemory();
  t.after(() => db.close());
  let firstKey;
  const posts = [];
  const mail = [];
  const calls = [];
  const checks = [];
  const deliveryProbes = [];
  const record = (name, status, detail) => checks.push({ name, status, ...detail });
  const env = {
    LEAD_INTAKE_FROM_EMAIL: 'sender@example.test',
    LEAD_INTAKE_EMAIL: inbox,
    STAGING_LEAD_VERIFIED_INBOX: inbox,
    TROVAN_LEAD_INTAKE_ENV: 'staging',
    POSTMARK_SERVER_TOKEN: 'fixture-only',
    LEADS_DB: binding,
    ...workerSettings,
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.postmarkapp.com/email', 'this harness forbids unhandled network activity');
    mail.push(JSON.parse(init.body));
    return Response.json(mailAccepted ? { ErrorCode: 0, MessageID: messageId } : { ErrorCode: 9 },
      { status: mailAccepted ? 200 : 422 });
  });

  async function expectStatus(name, urlString, expected, init) {
    const url = new URL(urlString);
    const req = new Request(url, init);
    calls.push({ method: req.method, url });
    let response;
    if (url.origin === frontendUrl) {
      assert.equal(req.headers.has('authorization'), false, 'do not send a Trovan session to the public site');
      if (req.method === 'POST') {
        if (drift) env.LEAD_INTAKE_EMAIL = 'wrong@example.test';
        const key = req.headers.get('Idempotency-Key');
        assert.match(key, /^[0-9a-f-]{36}$/);
        firstKey ??= key;
        assert.equal(key, firstKey, 'staging should retry the same logical submission');
        posts.push(await req.clone().json());
      }
      response = legacyReceipt && req.method === 'POST'
        ? Response.json({ accepted: true }, { status: 201 }) : await worker.fetch(req, env);
      if (staleHealth && url.pathname.endsWith('/health')) {
        response = Response.json({ status: 'ready', stagingInboxProbe: unrelatedId });
      }
      if (req.method === 'POST' && response.status === 201 && !legacyReceipt) {
        lead = await findWebsiteLeadForStaff(binding, db.prepare('SELECT id FROM marketing_leads').get().id);
      }
      if (req.method === 'POST' && response.status === 200 && wrongDuplicate) {
        response = Response.json({ ...await response.json(), id: unrelatedId });
      }
    } else {
      assert.equal(url.origin, backendUrl);
      assert.notEqual(req.method, 'POST', 'the hosted acceptance path must never submit to Nest');
      const token = req.headers.get('authorization');
      if (token !== 'Bearer synthetic-operator') {
        response = Response.json({}, { status: 403 });
      } else if (req.method === 'PATCH') {
        assert.equal(url.pathname.split('/').at(-1), lead.id);
        const input = await req.json();
        assert.deepEqual(input, { updatedAt: lead.updatedAt });
        const result = await closeWebsiteLeadForStaff(binding, lead.id, lead.updatedAt, unrelatedId);
        assert.equal(result.kind, 'closed');
        response = Response.json({ receipt: result.receipt });
      } else if (name === 'lead-intake:website-bridge-miss-http') {
        response = Response.json({ message: 'Website receipt not found.' }, {
          status: staffStore === 'offline' ? 503 : 404,
          ...(staffStore === 'generic-404' ? {} : {
            headers: { 'X-Trovan-Website-Receipt-Miss': staffStore === 'wrong-miss' ? unrelatedId : url.pathname.split('/').at(-1) },
          }),
        });
      } else {
        const found = await findWebsiteLeadForStaff(binding, url.pathname.split('/').at(-1));
        const payload = staffStore === 'empty' ? null : staffStore === 'wrong' ? { ...found, id: unrelatedId } : found;
        response = Response.json({ receipt: payload }, { status: payload ? 200 : 404 });
      }
    }
    record(name, response.status === expected ? 'pass' : 'fail');
    return response.status === expected ? { response, json: await response.json() } : null;
  }
  return { calls, checks, posts, mail, deliveryProbes,
    count: () => db.prepare('SELECT COUNT(*) AS n FROM marketing_leads').get().n,
    run: (overrides = {}) => probeWebsiteLeadIntake({
    frontendUrl, backendUrl, target: 'staging', allowWebsiteWrite: true, partialMode: false,
    verifiedInbox: inbox,
    tenantAuthToken: 'synthetic-customer', secondOrgAuthToken: 'synthetic-customer-two',
    operatorAuthToken: 'synthetic-operator', record, expectStatus,
    probePostmarkDelivery: async (...input) => { deliveryProbes.push(input); },
    ...overrides,
  }) };
}

test('actual Worker creates and deduplicates one receipt; staff closes that same ID', async (t) => {
  const fixture = harness(t);
  await fixture.run();
  assert.equal(fixture.checks.some(({ status }) => status !== 'pass'), false);
  assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:close-smoke-record-readback-proof')?.status, 'pass');
  assert.equal(fixture.posts.length, 2);
  assert.deepEqual(fixture.posts[0], fixture.posts[1]);
  assert.equal(fixture.mail.length, 1);
  assert.equal(fixture.mail[0].ReplyTo, fixture.posts[0].workEmail);
  assert.equal(fixture.mail[0].To, inbox);
  assert.deepEqual(fixture.deliveryProbes, [[messageId, {
    expectedInbox: inbox, receiptId: fixture.mail[0].Metadata.trovanLeadId,
  }]]);
});

for (const [label, options, overrides] of [
  ['missing runner inbox', {}, { verifiedInbox: '' }],
  ['production sales inbox', {}, { verifiedInbox: 'sales+test@trytrovan.com' }],
  ['multiple recipients', {}, { verifiedInbox: 'inbox@example.test,other@example.test' }],
  ['generic JSON bridge 404', { staffStore: 'generic-404' }],
  ['bridge miss for another ID', { staffStore: 'wrong-miss' }],
  ['unconfigured Worker verification', { workerSettings: { STAGING_LEAD_VERIFIED_INBOX: '' } }],
  ['Worker actual recipient mismatch', { workerSettings: { LEAD_INTAKE_EMAIL: 'wrong@example.test' } }],
  ['runner and Worker verification mismatch', {
    workerSettings: { LEAD_INTAKE_EMAIL: 'wrong@example.test', STAGING_LEAD_VERIFIED_INBOX: 'wrong@example.test' },
  }],
  ['production Worker', { workerSettings: { TROVAN_LEAD_INTAKE_ENV: undefined } }],
  ['stale or unrelated health response', { staleHealth: true }],
]) {
  test(`${label} stops before the synthetic POST`, async (t) => {
    const fixture = harness(t, options);
    await fixture.run(overrides);
    assert.equal(fixture.posts.length, 0);
    assert.equal(fixture.mail.length, 0);
    assert.equal(fixture.count(), 0);
    assert.ok(fixture.checks.some(({ status }) => status === 'fail'));
  });
}

test('the Worker refuses the POST if the recipient changes after the successful challenge', async (t) => {
  const fixture = harness(t, { drift: true });
  await fixture.run();
  assert.equal(fixture.posts.length, 1);
  assert.equal(fixture.mail.length, 0);
  assert.equal(fixture.count(), 0);
  assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:create-and-persist')?.status, 'fail');
});

test('provider delivery must match the receipt, message, sole verified recipient and delivery event', () => {
  const expected = { receiptId: unrelatedId, expectedInbox: inbox };
  const correct = {
    MessageID: messageId, Sandboxed: false, Metadata: { trovanLeadId: unrelatedId },
    Recipients: [inbox], MessageEvents: [{ Type: 'Delivered', Recipient: inbox }],
  };
  assert.equal(matchesStagingLeadDelivery(correct, messageId, expected), true);
  for (const wrong of [
    { MessageID: unrelatedId }, { Sandboxed: true }, { Metadata: { trovanLeadId: messageId } },
    { Recipients: [inbox, 'else@example.test'] }, { MessageEvents: [{ Type: 'Delivered', Recipient: 'else@example.test' }] },
  ]) assert.equal(matchesStagingLeadDelivery({ ...correct, ...wrong }, messageId, expected), false);
});

test('a disabled bridge stops before the synthetic send', async (t) => {
  const fixture = harness(t, { staffStore: 'offline' });
  await fixture.run();
  assert.equal(fixture.posts.length, 0);
  assert.equal(fixture.mail.length, 0);
  assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:website-bridge-miss-http')?.status, 'fail');
  assert.equal(fixture.checks.some(({ name }) => name === 'lead-intake:website-bridge-ready'), false);
});

for (const staffStore of ['empty', 'wrong']) {
  test(`fails staff readback from the ${staffStore} store without changing unrelated records`, async (t) => {
    const fixture = harness(t, { staffStore });
    await fixture.run();
    assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:public-receipt')?.status, 'pass');
    assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:durable-readback')?.status, 'fail');
    assert.equal(fixture.calls.some(({ method }) => method === 'PATCH'), false);
    assert.deepEqual(fixture.deliveryProbes, []);
  });
}

test('fails a generic Nest receipt and a duplicate that returns another lead', async (t) => {
  await t.test('generic Nest receipt', async (st) => {
    const fixture = harness(st, { legacyReceipt: true });
    await fixture.run();
    assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:public-receipt')?.status, 'fail');
    assert.equal(fixture.posts.length, 1);
    assert.equal(fixture.mail.length, 0);
  });
  await t.test('wrong duplicate ID', async (st) => {
    const fixture = harness(st, { wrongDuplicate: true });
    await fixture.run();
    assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:duplicate-public-receipt-contract')?.status, 'fail');
    assert.equal(fixture.mail.length, 1);
    assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:close-smoke-record-readback-proof')?.status, 'pass');
  });
});

test('a failed notification never retries and never proves delivery', async (t) => {
  const fixture = harness(t, { mailAccepted: false });
  await fixture.run();
  assert.equal(fixture.posts.length, 1);
  assert.equal(fixture.mail.length, 1);
  assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:postmark-api-accepted')?.status, 'fail');
  assert.deepEqual(fixture.deliveryProbes, []);
  assert.equal(fixture.checks.find(({ name }) => name === 'lead-intake:close-smoke-record-readback-proof')?.status, 'pass');
});

test('does not send any call outside explicit protected staging opt-in', async (t) => {
  const fixture = harness(t);
  for (const overrides of [
    { target: 'production' }, { allowWebsiteWrite: false }, { frontendUrl: backendUrl },
    { frontendUrl: 'http://website.staging.example.test' }, { operatorAuthToken: '' },
  ]) await fixture.run(overrides);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.checks.length, 5);
  assert.ok(fixture.checks.every(({ status }) => status === 'fail'));
});
