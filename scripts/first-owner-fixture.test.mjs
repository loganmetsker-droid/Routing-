import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseFirstOwnerArguments, requireFirstOwnerFixture } from './first-owner-fixture.mjs';

test('enrollment refuses to start with no fixture permission', () => {
  const cli = fileURLToPath(new URL('./enroll-first-owner-fixture.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--dry-run'], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /enrollment is disabled/);
  assert.equal(result.stdout, '');
});

test('enrollment refuses a remote Docker context and rejects account or database inputs', () => {
  assert.throws(() => requireFirstOwnerFixture({
    TROVAN_FIRST_OWNER_FIXTURE_ENABLED: '1', FLEET_RETAIN_FIXTURES: '1', FLEET_RETAIN_POSTGIS: '1',
    DOCKER_HOST: 'tcp://staging.example.invalid:2376',
  }), /disabled/);
  for (const forbidden of [['--email', 'owner@example.invalid'], ['--database-url', 'test'], ['--apply'], ['--confirm', 'yes']]) {
    assert.throws(() => parseFirstOwnerArguments(forbidden), /No account or database inputs/);
  }
  assert.deepEqual(parseFirstOwnerArguments([]), {});
  assert.deepEqual(parseFirstOwnerArguments(['--dry-run']), {});
  assert.throws(() => parseFirstOwnerArguments(['--confirm', '0'.repeat(64)]), /exact approved synthetic enrollment plan/);
});
