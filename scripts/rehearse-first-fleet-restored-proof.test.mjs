import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { assertCorrectedDestinations, assertRestoredJourneyBindings, copyJourneyFiles } from './rehearse-first-fleet-restored-proof.mjs';

// Actual independent fixture files. Only the SQL projection is simulated.
function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'trovan-binding-')));
  if (process.env.FLEET_RETAIN_FIXTURES !== '1') t.after(() => rmSync(base, { recursive: true }));
  const storage = join(base, 'source'), scratch = join(base, 'backup');
  mkdirSync(scratch);
  const organizationId = randomUUID(), routeId = randomUUID();
  const rows = new Map();
  const receipts = [0, 1].map(index => {
    const stopId = randomUUID(), jobId = randomUUID();
    const proofs = ['BOL', 'DOCUMENT'].map(type => {
      const name = 'synthetic-' + type.toLowerCase() + '.pdf';
      const key = organizationId + '/' + stopId + '/123-' + randomUUID() + '-' + name;
      const bytes = Buffer.from('%PDF-1.4\n% ' + index + ' ' + type + '\n%%EOF\n');
      mkdirSync(dirname(join(storage, key)), { recursive: true });
      writeFileSync(join(storage, key), bytes, { flag: 'wx' });
      return { id: randomUUID(), type, name, key, provider: 'local', uri: 'local-proof://' + key,
        digest: createHash('sha256').update(bytes).digest('hex'), size: String(bytes.length) };
    });
    rows.set(stopId, proofs);
    return { jobId, stopId, routeId, files: proofs.map(p => ({ name: p.name, sha256: p.digest })) };
  });
  let expectedDb = 'source';
  const target = { name: 'source', sql(db, sql) {
    assert.equal(db, expectedDb);
    assert.ok(sql.includes("organization_id='" + organizationId + "'"));
    const key = [...rows.keys()].find(id => sql.includes("route_run_stop_id='" + id + "'"));
    assert.ok(key);
    return JSON.stringify([...rows.get(key)].reverse());
  } };
  const journey = { organizationId, routeId, receipts };
  const [first, second] = rows.values();
  return { first, second, storage, copy: () => copyJourneyFiles(target, journey, storage, scratch),
    verify(files) {
      expectedDb = 'recovered';
      assertRestoredJourneyBindings(target, 'recovered', journey, files);
    } };
}

test('both stops keep original bytes and independent backups regardless of SQL row order', t => {
  const f = fixture(t);
  const files = f.copy();
  assert.equal(files.length, 4);
  f.verify(files);
  for (const file of files) {
    assert.notEqual(file.primaryFile, file.backup);
    assert.deepEqual(readFileSync(file.backup), readFileSync(file.primaryFile));
    assert.ok(existsSync(file.primaryFile));
  }
});

test('restored board must match the original visit, signature and artifact count without private fields', async () => {
  const { assertProofQueue } = await import('./first-fleet-exports.mjs');
  const visit = { routeId: 'r', stopId: 's', jobId: 'j', signatureRequired: true };
  const proofStatus = { proofRequired: true, signatureCaptured: true, capturedCount: 3, requiredProofComplete: true };
  const stop = { id: 's', routeId: 'r', jobId: 'j', status: 'SERVICED', proofStatus };
  assertProofQueue([stop], [visit]);
  assert.throws(() => assertProofQueue([stop], []));
  assert.throws(() => assertProofQueue([{ ...stop, jobId: 'other' }], [visit]));
  for (const change of [{ signatureCaptured: false }, { capturedCount: 2 }, { requiredProofComplete: false },
    { metadata: { strokes: [] } }, { signatureProofId: 'private' }, { uri: 'private' }]) {
    assert.throws(() => assertProofQueue([{ ...stop, proofStatus: { ...proofStatus, ...change } }], [visit]));
  }
});

test('reversed BOL and supporting document types cannot qualify with intact files and digests', t => {
  const f = fixture(t);
  f.first[0].type = 'DOCUMENT';
  f.first[1].type = 'BOL';
  assert.throws(f.copy, /proof kind/);
});

test('a missing source object cannot produce a successful receipt', t => {
  const f = fixture(t);
  const row = f.first[0];
  row.key = row.key.replace('/123-', '/456-');
  row.uri = 'local-proof://' + row.key;
  assert.throws(f.copy, { code: 'ENOENT' });
});

for (const fault of ['altered', 'swapped']) {
  test(fault + ' same-size source bytes fail even with unchanged SQL checksums', t => {
    const f = fixture(t);
    const firstPath = join(f.storage, f.first[0].key);
    const otherPath = join(f.storage, f.second[0].key);
    const original = readFileSync(firstPath);
    const bytes = fault === 'swapped' ? readFileSync(otherPath) : Buffer.from(original);
    if (fault === 'altered') bytes[1] ^= 1;
    else writeFileSync(otherPath, original);
    assert.equal(bytes.length, original.length);
    writeFileSync(firstPath, bytes);
    assert.throws(f.copy, /Proof backup digest mismatch/);
  });
}

for (const [label, change, error] of [
  ['file ID', f => { f.second[1].id = randomUUID(); }, /Restored proof binding changed/],
  ['size', f => { f.first[0].size = '1'; }, /Restored proof binding changed/],
  ['storage key and URI together', f => {
    const p = f.second[0];
    p.key = p.key.replace('/123-', '/456-');
    p.uri = 'local-proof://' + p.key;
  }, /Restored proof binding changed/],
  ['document type', f => { f.second[1].type = 'BOL'; }, /proof kind/],
  ['missing proof', f => { f.second.pop(); }, /two file proofs/],
  ['extra proof', f => { f.first.push(f.first[0]); }, /two file proofs/],
  ['same-name files between stops', f => {
    [f.first[0], f.second[0]] = [f.second[0], f.first[0]];
  }, /dispatcher download/],
]) {
  test('restored proof cannot change: ' + label, t => {
    const f = fixture(t);
    const files = f.copy();
    change(f);
    assert.throws(() => f.verify(files), error);
  });
}

test('restored destinations must preserve both versions and bind only the corrected source to each visit', () => {
  const receipts = [true, false].map(signatureRequired => ({
    jobId: randomUUID(), stopId: randomUUID(), signatureRequired,
  }));
  const corrections = {};
  const rows = receipts.flatMap(({ jobId, stopId, signatureRequired }, i) => {
    const original = { source: randomUUID(), address: 'original ' + i, pin: { lat: 39, lng: -94 } };
    const current = { source: randomUUID(), address: i ? original.address : 'new dock', pin: { lat: 39.1 + i, lng: -94 } };
    const policy = { id: randomUUID(), delivery: signatureRequired };
    corrections[jobId] = { original, current, policy };
    return [
      { job: jobId, ...original, active: false, stop: null, seq: null, required: null, policy, destination: current.address, location: current.pin },
      { job: jobId, ...current, active: true, stop: stopId, seq: i + 1, required: signatureRequired, policy, destination: current.address, location: current.pin },
    ];
  });
  const journey = { receipts, corrections, routeId: randomUUID(), organizationId: randomUUID() };
  const verify = data => assertCorrectedDestinations({ sql: () => JSON.stringify(data) }, 'fixture', journey);
  verify(rows.toReversed());
  for (const mutate of [
    data => data.pop(),
    data => { data[0].stop = data[1].stop; },
    data => { data[0].pin = data[1].pin; },
    data => { data[1].location = data[0].pin; },
    data => { data[3].pin = data[2].pin; },
    data => { data[1].source = data[0].source; },
    data => { data[3].policy.id = randomUUID(); },
    data => { data[3].required = true; },
    data => { data[1].seq = 2; },
  ]) {
    const damaged = JSON.parse(JSON.stringify(rows));
    mutate(damaged);
    assert.throws(() => verify(damaged), assert.AssertionError);
  }
});
