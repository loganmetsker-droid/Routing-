import assert from 'node:assert/strict';
import test from 'node:test';
import site from '../workers/site.mjs';
import bridge from '../workers/website-lead-bridge.mjs';
import { websiteIntakeMemory } from './fixtures/website-intake-memory.mjs';

const actorId = '1b0f22a9-9d82-4cea-82be-e91a29e02f40';
const secret = 'b'.repeat(64);
const version = '2026-11-24T00:00:00.000Z';
const receiptId = '17589f5e-7b96-4d1f-980f-1104dd86bcdf';
const pathname = '/internal/website-leads/' + receiptId;
const bridgeRequest = (opts = {}) => new Request('https://bridge.example.test' + pathname, {
  method: opts.method || 'GET',
  headers: { 'X-Trovan-Bridge-Token': opts.secret ?? secret, 'X-Trovan-Bridge-Env': opts.env ?? 'staging' },
  ...(opts.method === 'PATCH' ? { body: JSON.stringify({actorId, updatedAt: version}) } : {}),
});

test('the private handler denies untrusted calls and never dispatches from the public Worker', async () => {
  const noReads = { withSession() { assert.fail('No storage without an authorized environment.'); } };
  const env = { LEADS_DB: noReads, WEBSITE_LEAD_BRIDGE_SECRET: secret, WEBSITE_LEAD_BRIDGE_ENV: 'staging',
    WEBSITE_LEAD_BRIDGE_INERT: 'false' };
  assert.equal((await bridge.fetch(bridgeRequest({secret: ''}), env)).status, 403);
  assert.equal((await bridge.fetch(bridgeRequest({secret: 'c'.repeat(64)}), env)).status, 403);
  assert.equal((await bridge.fetch(bridgeRequest({env: 'production'}), env)).status, 503);
  assert.equal((await bridge.fetch(bridgeRequest(), {...env, WEBSITE_LEAD_BRIDGE_ENV:'production'})).status, 503);
  assert.equal((await site.fetch(bridgeRequest(), {...env, ASSETS:{fetch: () => new Response('No public receipt handler', {status: 404})}})).status, 404);
});

test('the bridge denies reads and closes before touching storage unless explicitly activated', async (t) => {
  let storageAccesses = 0;
  const storage = new Proxy({}, { get() { storageAccesses++; throw new Error('Unexpected storage access'); } });
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('An inert bridge may not call a provider.'));
  const env = { LEADS_DB: storage, WEBSITE_LEAD_BRIDGE_SECRET: secret, WEBSITE_LEAD_BRIDGE_ENV: 'staging' };
  for (const setting of [undefined, '', true, false, 'true', 'False', 'false ']) {
    const bindings = setting === undefined ? env : { ...env, WEBSITE_LEAD_BRIDGE_INERT: setting };
    for (const method of ['GET', 'PATCH']) {
      const res = await bridge.fetch(bridgeRequest({method}), bindings);
      assert.equal(res.status, 503);
      assert.equal(storageAccesses, 0, `${method} reached storage with setting ${String(setting)}`);
      assert.deepEqual(await res.json(), {error: 'Unavailable.'});
    }
  }
  assert.equal(outbound.mock.callCount(), 0);
});

test('explicit activation preserves the authenticated, initialized receipt-miss response', async (t) => {
  const {db, binding} = websiteIntakeMemory();
  t.after(() => db.close());
  const res = await bridge.fetch(bridgeRequest(), {
    LEADS_DB: binding, WEBSITE_LEAD_BRIDGE_SECRET: secret, WEBSITE_LEAD_BRIDGE_ENV: 'staging',
    WEBSITE_LEAD_BRIDGE_INERT: 'false',
  });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), {code: 'WEBSITE_RECEIPT_NOT_FOUND_V1', receiptId});
});

test('a status-write failure rolls back the preceding close audit with no email attempt', async (t) => {
  const {db, binding} = websiteIntakeMemory();
  t.after(() => db.close());
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('A close may not send mail.'));
  db.prepare(`INSERT INTO marketing_leads (id, name, work_email, company, fleet_size,
    request_type, source, status, notification_status, ip_hash, created_at, updated_at)
    VALUES (?, 'Test', 'test@example.test', 'Fixture Fleet', '5–15', 'Support', 'fixture',
    'new', 'pending', 'fixture', ?, ?)`).run(receiptId, version, version);
  db.exec(`CREATE TEMP TRIGGER stop_close BEFORE UPDATE OF status ON marketing_leads
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
  const res = await bridge.fetch(bridgeRequest({method: 'PATCH'}), {
    LEADS_DB: binding, WEBSITE_LEAD_BRIDGE_SECRET: secret, WEBSITE_LEAD_BRIDGE_ENV: 'staging',
    WEBSITE_LEAD_BRIDGE_INERT: 'false',
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'Website receipts are unavailable.');
  assert.equal(db.prepare('SELECT status FROM marketing_leads').get().status, 'new');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM website_lead_close_audit').get().n, 0);
  assert.equal(outbound.mock.callCount(), 0);
});

test('the bridge cannot return an initialized miss when the audit table is absent', async (t) => {
  const {db, binding} = websiteIntakeMemory();
  t.after(() => db.close());
  db.exec('DROP TABLE website_lead_close_audit');
  const res = await bridge.fetch(bridgeRequest(), {
    LEADS_DB: binding, WEBSITE_LEAD_BRIDGE_SECRET: secret, WEBSITE_LEAD_BRIDGE_ENV: 'staging',
    WEBSITE_LEAD_BRIDGE_INERT: 'false',
  });
  assert.equal(res.status, 503);
});
