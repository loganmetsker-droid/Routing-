// Opt-in LOCAL proof-object drill after a backend build. No URLs, buckets, database,
// provider credentials, customer file arguments or changes to the running application.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = realpathSync(fileURLToPath(import.meta.url));
const root = dirname(dirname(self));
const product = join(root, 'backend/dist/backend/src/modules/dispatch/services/proof-storage.service.js');
const scope = { organizationId: 'synthetic-fleet', routeRunStopId: 'synthetic-stop' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const require = createRequire(import.meta.url);

async function child() {
  const [phase] = process.argv.slice(2);
  assert.ok(process.permission && process.env.STORAGE_MODE === 'local');
  assert.ok(['create', 'restore', 'verify-absent', 'verify'].includes(phase));
  const target = realpathSync(process.env.PROOF_STORAGE_DIR);
  assert.match(basename(dirname(target)), /^trovan-proof-recovery-[A-Za-z0-9]{6}$/);
  assert.equal(basename(target), phase === 'create' ? 'primary' : 'recovery');
  const { ProofStorageService } = require(product);
  const storage = new ProofStorageService();
  if (phase === 'create') {
    const bytes = Buffer.from('%PDF-1.4\n% synthetic-' + randomBytes(16).toString('hex') + '\n%%EOF\n');
    const original = { digest: sha(bytes), length: bytes.length };
    const proof = await storage.saveProofFile({ ...scope, type: 'DOCUMENT', originalName: 'recover.pdf',
      mimeType: 'application/pdf', buffer: bytes });
    assert.equal(proof.metadata.checksumSha256, original.digest);
    return process.stdout.write(JSON.stringify({ proof, original })); // no payload or login material
  }
  const { proof, original, primary } = JSON.parse(readFileSync(0, 'utf8'));
  const key = proof.metadata.storageKey;
  assert.match(key, /^synthetic-fleet\/synthetic-stop\/\d+-[0-9a-f-]{36}-recover\.pdf$/);
  assert.equal(proof.uri, 'local-proof://' + key);
  assert.equal(process.permission.has('fs.read', primary), false, 'Primary must be outside this process’s readable roots');
  await assert.rejects(() => readFile(primary), { code: 'ERR_ACCESS_DENIED' });
  if (phase === 'restore') {
    const backup = join(process.env.BACKUP_DIR, key), restored = join(process.env.PROOF_STORAGE_DIR, key);
    assert.equal(process.permission.has('fs.write', backup), false);
    assert.equal(sha(readFileSync(backup)), original.digest, 'Backup digest mismatch');
    mkdirSync(dirname(restored), { recursive: true });
    copyFileSync(backup, restored, constants.COPYFILE_EXCL); // never overwrite
    return;
  }
  assert.equal(process.permission.has('fs.write', target), false);
  assert.equal(process.permission.has('fs.read', join(dirname(target), 'backup', key)), false);
  if (phase === 'verify-absent') {
    assert.equal(await storage.checkProofObjectPresence(proof, scope), 'absent');
    await assert.rejects(() => storage.readProofFile(proof.uri, proof.metadata, scope), /not available/);
    return;
  }
  assert.equal(phase, 'verify');
  assert.equal(await storage.checkProofObjectPresence(proof, scope), 'present');
  const download = await storage.readProofFile(proof.uri, proof.metadata, scope);
  const chunks = [];
  for await (const chunk of download.body) chunks.push(chunk);
  const readback = Buffer.concat(chunks);
  assert.equal(readback.length, original.length, 'Recovered proof length mismatch');
  assert.equal(sha(readback), original.digest, 'Recovered proof digest mismatch');
  for (const other of [{ ...scope, organizationId: 'another-fleet' }, { ...scope, routeRunStopId: 'another-stop' }]) {
    await assert.rejects(() => storage.readProofFile(proof.uri, proof.metadata, other), /does not belong/);
  }
}

function run() {
  assert.ok(existsSync(product), 'Build backend first: npm run build --workspace=backend');
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'trovan-proof-recovery-')));
  const primary = join(scratch, 'primary'), backup = join(scratch, 'backup'), recovery = join(scratch, 'recovery');
  try {
    assert.ok(!scratch.startsWith(root + sep), 'Use the system temp folder outside the repository');
    for (const dir of [primary, backup, recovery]) mkdirSync(dir, { mode: 0o700 });
    const permFlag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
    const invoke = (phase, data, expectation) => {
      const source = phase === 'create';
      const args = [permFlag, '--allow-fs-read=' + root, '--allow-fs-read=' + (source ? primary : recovery)];
      if (source || phase === 'restore') args.push('--allow-fs-write=' + (source ? primary : recovery));
      if (phase === 'restore') args.push('--allow-fs-read=' + backup);
      const out = spawnSync(process.execPath, [...args, self, phase], {
        env: { NODE_ENV: 'test', STORAGE_MODE: 'local', PROOF_STORAGE_DIR: source ? primary : recovery,
          ...(phase === 'restore' ? { BACKUP_DIR: backup } : {}) },
        input: JSON.stringify(data ?? {}), encoding: 'utf8', timeout: 10000,
      });
      assert.ifError(out.error);
      assert.equal(out.signal, null);
      if (expectation) { assert.notEqual(out.status, 0); assert.match(out.stderr, expectation); }
      else assert.equal(out.status, 0, out.stderr);
      return out.stdout;
    };
    const data = JSON.parse(invoke('create'));
    const key = data.proof.metadata.storageKey;
    assert.match(key, /^synthetic-fleet\/synthetic-stop\/\d+-[0-9a-f-]{36}-recover\.pdf$/);
    data.primary = join(primary, key);
    const copy = join(backup, key), destination = join(recovery, key);
    mkdirSync(dirname(copy), { recursive: true });
    invoke('verify-absent', data);
    invoke('restore', data, /ENOENT/); // a missing independently stored backup cannot pass
    assert.equal(existsSync(destination), false);
    writeFileSync(copy, 'synthetic damaged backup', { flag: 'wx' });
    invoke('restore', data, /Backup digest mismatch/);
    assert.equal(existsSync(destination), false);
    rmSync(copy); // only the generated corrupt negative-control fixture
    copyFileSync(data.primary, copy, constants.COPYFILE_EXCL);
    invoke('restore', data);
    invoke('restore', data, /EEXIST/);
    invoke('verify', data);
    const damaged = readFileSync(destination); damaged[0] ^= 1;
    writeFileSync(destination, damaged); // only the disposable recovery target
    invoke('verify', data, /Recovered proof digest mismatch/);
    console.log('PASS missing recovered object reported unavailable, missing and corrupt synthetic backups rejected, existing target not overwritten.');
    console.log('PASS fresh restricted process with primary access denied restored the independent copy; real proof reader matched original size and SHA-256.');
    console.log('PASS mismatched organization/stop refused by product storage; equal-length damaged recovery failed the independent digest check.');
    console.log('Local storage scope and file recovery only: not restored HTTP identity, provider recovery, retention, RPO or RTO.');
  } finally { rmSync(scratch, { recursive: true }); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  if (process.argv.length === 2) run();
  else await child();
}
