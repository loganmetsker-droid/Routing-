import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkRestoreTarget, restoreRunMarker } from './verify-first-fleet-restored-access.mjs';

test('restore verification accepts only the matching phase and loopback database, before connecting', t => {
  const directory = mkdtempSync(join(tmpdir(), 'trovan-restore-guard-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'runner');
  mkdirSync(cwd);
  const nonce = randomUUID();
  const source = 'postgresql://p0:local@127.0.0.1:54211/trovan6_audit_p0';
  const copy = source.replace('_p0', '_restore');
  assert.doesNotThrow(() => checkRestoreTarget('prepare', source, nonce, cwd));
  assert.doesNotThrow(() => checkRestoreTarget('verify', copy, nonce, cwd));
  for (const [phase, url, token] of [
    ['verify', source, nonce], ['prepare', copy, nonce], ['other', copy, nonce], ['verify', copy, ''],
    ['verify', copy.replace('127.0.0.1', 'stage.invalid'), nonce], ['verify', copy.replace(':54211', ''), nonce],
    ['verify', copy + '?host=other.invalid', nonce], ['verify', copy + '#production', nonce],
  ]) assert.throws(() => checkRestoreTarget(phase, url, token, cwd));
  writeFileSync(join(directory, '.env'), '# synthetic');
  assert.throws(() => checkRestoreTarget('verify', copy, nonce, cwd), /Dotenv/);
  assert.throws(() => restoreRunMarker('not-generated-uuid'));
  assert.notEqual(restoreRunMarker(nonce), restoreRunMarker(randomUUID()));
});
