import assert from 'node:assert/strict';
import test from 'node:test';
import website from '../workers/site.mjs';
import * as receiptReader from '../workers/website-lead-readback.mjs';

import { websiteIntakeMemory } from './fixtures/website-intake-memory.mjs';

const submit = (env, key) => website.fetch(new Request('https://intake.example.test/api/marketing-leads', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
  body: JSON.stringify({
    name: 'Fixture Buyer', company: 'Fixture Fleet', workEmail: 'buyer@example.test',
    requestType: 'Implementation planning', fleetSize: '16–35', notes: 'Private fixture note',
  }),
}), env);

test('the private reader reconciles the actual website receipt without exposing contact fields', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { assert.fail('No outbound network permitted'); });
  const { db, binding } = websiteIntakeMemory();
  t.after(() => db.close());
  const env = { LEADS_DB: binding };
  const key = crypto.randomUUID();
  const response = await submit(env, key);
  assert.equal(response.status, 201);
  const receipt = await response.json();
  const duplicate = await submit(env, key);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).id, receipt.id);
  const reads = await receiptReader.listWebsiteLeadReceipts(binding);
  const createdAt = db.prepare('SELECT created_at FROM marketing_leads WHERE id = ?').get(receipt.id).created_at;
  assert.deepEqual(reads, [{
    id: receipt.id, company: 'Fixture Fleet', requestType: 'Implementation planning',
    notificationStatus: 'skipped', createdAt,
  }]);
  assert.deepEqual(await receiptReader.findWebsiteLeadReceipt(binding, receipt.id), reads[0]);
  assert.equal(await receiptReader.findWebsiteLeadReceipt(binding, crypto.randomUUID()), null);
  assert.equal(await receiptReader.findWebsiteLeadReceipt(binding, 'invalid'), null);
});


test('the published intake Worker remains POST-only and has no route into the reader', async () => {
  assert.equal(receiptReader.default, undefined);
  assert.equal((await website.fetch(new Request('https://intake.example.test/api/marketing-leads'), {})).status, 405);
});

test('exact lookup also finds older receipts outside the bounded list', async (t) => {
  const { db, binding } = websiteIntakeMemory();
  t.after(() => db.close());
  let first;
  for (let i = 0; i < 27; i++) {
    const id = `f1000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    first ??= id;
    const iso = '2026-11-21T12:00:00.000Z';
    db.prepare(`INSERT INTO marketing_leads
      (id, name, work_email, company, fleet_size, request_type, source, status, notification_status, ip_hash, created_at, updated_at)
      VALUES (?, 'Fixture', 'buyer@example.test', ?, '16–35', 'Book demo', 'fixture', 'new', 'pending', 'fixture', ?, ?)`)
      .run(id, `Fleet ${i}`, iso, iso);
  }
  const receipts = await receiptReader.listWebsiteLeadReceipts(binding);
  assert.equal(receipts.length, 25);
  assert.equal(receipts[0].company, 'Fleet 26');
  assert.equal(receipts.at(-1).company, 'Fleet 2');
  assert.equal((await receiptReader.findWebsiteLeadReceipt(binding, first)).company, 'Fleet 0');
});

test('healthy empty storage differs from unconfigured, failed, or malformed reads', async (t) => {
  const {db, binding} = websiteIntakeMemory();
  t.after(() => db.close());
  assert.deepEqual(await receiptReader.listWebsiteLeadReceipts(binding), []);
  const safeError = { name: 'WebsiteLeadReadbackUnavailable', message: 'Website lead receipts are unavailable.' };
  for (const db of [
    undefined,
    { withSession() { throw new Error('internal fixture storage diagnostic'); } },
    { withSession: () => ({ prepare: () => ({ bind: () => ({ all: async () => ({ success: false, results: [] }) }) }) }) },
    { withSession: () => ({ prepare: () => ({ bind: () => ({ all: async () => ({ success: true, results: [{ id: 'missing projection' }] }) }) }) }) },
  ]) {
    await assert.rejects(receiptReader.listWebsiteLeadReceipts(db), safeError);
    await assert.rejects(receiptReader.findWebsiteLeadReceipt(db, crypto.randomUUID()), safeError);
  }
});
