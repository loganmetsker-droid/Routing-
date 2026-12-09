import assert from 'node:assert/strict';
import test from 'node:test';
import { websiteIntakeMemory } from './fixtures/website-intake-memory.mjs';

import site, { validateLeadPayload } from '../workers/site.mjs';

const validLead = {
  name: 'Jordan Lee',
  workEmail: 'Jordan@Example.com',
  company: 'Example Logistics',
  fleetSize: '16–35',
  exactFleetSize: 24,
  requestType: 'Book demo',
  notes: 'Interested in assisted-pilot onboarding.',
  source: 'trytrovan.com',
  pagePath: '/pricing',
  website: '',
};

test('Cloudflare lead validation accepts and normalizes a valid request', () => {
  const result = validateLeadPayload(validLead);
  assert.equal(result.ok, true);
  assert.equal(result.lead.workEmail, 'jordan@example.com');
  assert.equal(result.lead.exactFleetSize, 24);
});

test('Cloudflare lead validation rejects unknown request types', () => {
  const result = validateLeadPayload({ ...validLead, requestType: 'Buy now' });
  assert.deepEqual(result, { ok: false, error: 'Select a valid request type.' });
});

test('Cloudflare lead validation rejects malformed email and fleet values', () => {
  assert.equal(validateLeadPayload({ ...validLead, workEmail: 'not-an-email' }).ok, false);
  assert.equal(validateLeadPayload({ ...validLead, exactFleetSize: 0 }).ok, false);
  assert.equal(validateLeadPayload({ ...validLead, fleetSize: 'Unlimited' }).ok, false);
});

test('Cloudflare lead validation preserves the honeypot for silent rejection', () => {
  const result = validateLeadPayload({ ...validLead, website: 'https://spam.example' });
  assert.equal(result.ok, true);
  assert.equal(result.lead.website, 'https://spam.example');
});

test('rollout intake persists independently of the app API, deduplicates and throttles', async (t) => {
  const { db: sqlite, binding } = websiteIntakeMemory();
  t.after(() => sqlite.close());
  const notices = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.postmarkapp.com/email');
    notices.push(JSON.parse(options.body));
    return Response.json({ ErrorCode: 0, MessageID: 'synthetic-receipt' });
  });
  const env = {
    LEADS_DB: binding,
    POSTMARK_SERVER_TOKEN: 'fixture-not-a-secret',
    LEAD_INTAKE_EMAIL: 'operator@example.test',
    LEAD_INTAKE_FROM_EMAIL: 'website@example.test',
  };
  const submit = (workEmail, key = crypto.randomUUID(), details = {}) => site.fetch(new Request('https://site.example.test/api/marketing-leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.42', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify({ ...validLead, workEmail, requestType: 'Implementation planning', ...details }),
  }), env);

  const key = crypto.randomUUID();
  const result = await submit('buyer@example.test', key);
  assert.equal(result.status, 201);
  const receipt = await result.json();
  assert.notEqual(receipt.id, key);
  assert.equal(receipt.notificationStatus, 'sent');
  const row = sqlite.prepare('SELECT * FROM marketing_leads WHERE id = ?').get(receipt.id);
  assert.equal(row.request_type, 'Implementation planning');
  assert.equal(row.status, 'new');
  assert.equal(row.notification_message_id, 'synthetic-receipt');
  assert.equal(notices[0].ReplyTo, 'buyer@example.test');
  assert.equal(notices[0].Metadata.trovanLeadId, receipt.id);

  const duplicate = await submit('buyer@example.test', key);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { ...receipt, duplicate: true });
  assert.equal(notices.length, 1);
  const conflict = await submit('buyer@example.test', key, { requestType: 'Privacy Rights Request' });
  assert.equal(conflict.status, 409);
  assert.deepEqual(Object.keys(await conflict.json()), ['error']);
  assert.equal((await submit('buyer@example.test', 'not-a-key')).status, 400);
  const privacy = await submit('buyer@example.test', crypto.randomUUID(), { requestType: 'Privacy Rights Request' });
  assert.equal(privacy.status, 201);
  assert.notEqual((await privacy.json()).id, receipt.id);
  const olderTab = await submit('buyer@example.test', null);
  assert.equal(olderTab.status, 201, 'clients without a key do not merge by email');
  assert.equal(notices.length, 3);

  // Synthetic distinct contacts from the same address should reach the
  // configured rate limit without producing a row or mail for a denied request.
  let denied;
  for (let i = 0; i < 12; i += 1) {
    const response = await submit(`buyer-${i}@example.test`);
    if (response.status === 429) {
      denied = response;
      assert.equal(sqlite.prepare('SELECT id FROM marketing_leads WHERE work_email = ?').get(`buyer-${i}@example.test`), undefined);
      break;
    }
    assert.equal(response.status, 201);
  }
  assert.ok(denied);
  assert.ok(denied.headers.get('Retry-After'));
  assert.equal((await submit('buyer@example.test', key)).status, 200, 'persisted retries survive a full rate window');
  const deniedRead = await site.fetch(new Request('https://site.example.test/api/marketing-leads'), env);
  assert.equal(deniedRead.status, 405);
  assert.equal(notices.length, sqlite.prepare('SELECT COUNT(*) AS count FROM marketing_leads').get().count);
});

test('concurrent or lost-response retries reserve a single mail attempt', { timeout: 3000 }, async (t) => {
  const { db, binding } = websiteIntakeMemory();
  t.after(() => db.close());
  let entered, release;
  const mailing = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { release = resolve; });
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    entered();
    await waiting;
    throw new Error('Synthetic provider timeout after possible acceptance');
  });
  const key = crypto.randomUUID();
  const submit = () => site.fetch(new Request('https://site.example.test/api/marketing-leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(validLead),
  }), { LEADS_DB: binding, POSTMARK_SERVER_TOKEN: 'fixture', LEAD_INTAKE_FROM_EMAIL: 'from@example.test', LEAD_INTAKE_EMAIL: 'to@example.test' });
  const primary = submit();
  await mailing;
  try {
    const same = await submit();
    assert.equal(same.status, 200);
    const retry = await same.json();
    assert.equal(retry.notificationStatus, 'pending');
    release();
    const created = await primary;
    assert.equal(created.status, 201);
    assert.equal((await created.json()).id, retry.id);
    assert.deepEqual(await (await submit()).json(), retry);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM marketing_leads').get().total, 1);
    assert.equal(attempts, 1);
  } finally {
    release();
  }
});

test('an unconfirmed storage write returns a recoverable error and does not send mail', async (t) => {
  const send = t.mock.method(globalThis, 'fetch', () => assert.fail('No email after a failed write'));
  const response = await site.fetch(new Request('https://site.example.test/api/marketing-leads', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(validLead),
  }), { LEADS_DB: { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('fixture private error'); } }) }) } });
  assert.equal(response.status, 503);
  assert.deepEqual(Object.keys(await response.json()), ['error']);
  assert.equal(send.mock.callCount(), 0);
});

test('an insert that commits but loses its acknowledgment is reconciled without mailing', async (t) => {
  const { db, binding } = websiteIntakeMemory();
  t.after(() => db.close());
  const send = t.mock.method(globalThis, 'fetch', () => assert.fail('No automatic send after an unknown write'));
  let loseAck = true;
  const env = {
    LEADS_DB: { prepare(sql) {
      return { bind(...args) {
        const prepared = binding.prepare(sql).bind(...args);
        return { ...prepared, async run() {
          const result = await prepared.run();
          if (loseAck) {
            loseAck = false;
            throw new Error('Synthetic lost write acknowledgment');
          }
          return result;
        } };
      } };
    } },
    POSTMARK_SERVER_TOKEN: 'fixture', LEAD_INTAKE_FROM_EMAIL: 'from@example.test', LEAD_INTAKE_EMAIL: 'to@example.test',
  };
  const key = crypto.randomUUID();
  const submit = () => site.fetch(new Request('https://site.example.test/api/marketing-leads', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(validLead),
  }), env);
  assert.equal((await submit()).status, 503);
  const retry = await submit();
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), {
    id: db.prepare('SELECT id FROM marketing_leads').get().id,
    duplicate: true,
    notificationStatus: 'pending',
  });
  assert.equal(send.mock.callCount(), 0);
});
