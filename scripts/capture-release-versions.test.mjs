import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { projectReleaseVersionHistory } from './project-release-version-history.mjs';

const timestamp = '2026-11-21T12:00:00.000Z';
const release = 'a'.repeat(40);
const runId = '123456789';
const runAttempt = '3';
const deploymentId = 'd5d5d5d5-1111-2222-3333-444444444444';
const version = 'e6e6e6e6-1111-2222-3333-444444444444';
const otherVersion = 'f7f7f7f7-1111-2222-3333-444444444444';
const wranglerRows = [{
  id: deploymentId, created_on: timestamp,
  author_email: 'operator@example.invalid', annotations: { 'workers/message': 'do not copy' },
  versions: [{ version_id: version, percentage: 75, description: 'do not copy' }, { version_id: otherVersion, percentage: 25 }],
}];
const renderRows = [{
  deploy: {
    id: 'dep-candidate1', status: 'live', createdAt: timestamp,
    commit: { id: release, message: 'do not copy' },
    image: { registryCredential: 'do not copy' },
  },
  cursor: 'do not copy',
}];

test('retains only rollback identifiers, timestamps, traffic weights and allowed status', () => {
  assert.deepEqual(projectReleaseVersionHistory('cloudflare', wranglerRows), [{
    id: deploymentId, created_on: timestamp,
    versions: [{ version_id: version, percentage: 75 }, { version_id: otherVersion, percentage: 25 }],
  }]);
  assert.deepEqual(projectReleaseVersionHistory('render', renderRows), [{
    id: 'dep-candidate1', status: 'live', createdAt: timestamp, commitSha: release,
  }]);
  assert.deepEqual(projectReleaseVersionHistory('render', [{
    deploy: { id: 'dep-image1', status: 'deactivated', createdAt: timestamp, image: { ref: 'not retained' } },
  }])[0], { id: 'dep-image1', status: 'deactivated', createdAt: timestamp, commitSha: null });
  assert.deepEqual(projectReleaseVersionHistory('cloudflare', []), []);
  assert.deepEqual(projectReleaseVersionHistory('render', []), []);
});

test('rejects an unknown provider shape and unsafe values in otherwise allowed fields', () => {
  assert.throws(() => projectReleaseVersionHistory('cloudflare', { deployments: [] }), /list/);
  assert.throws(() => projectReleaseVersionHistory('cloudflare', [
    { ...wranglerRows[0], created_on: 'operator@example.invalid' },
  ]), /metadata/);
  assert.throws(() => projectReleaseVersionHistory('render', [
    { deploy: { ...renderRows[0].deploy, commit: { id: 'do not copy' } } },
  ]), /metadata/);
});

function captureFixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'trovan-release-version-capture-'));
  const binDir = join(cwd, 'bin');
  mkdirSync(binDir);
  mkdirSync(join(cwd, 'scripts'));
  for (const file of ['project-release-version-history.mjs', 'release-candidate-integrity.mjs', 'rollback-evidence.mjs']) {
    const source = new URL(`./${file}`, import.meta.url);
    writeFileSync(join(cwd, 'scripts', file), readFileSync(source));
  }
  const stub = (name, body) => writeFileSync(join(binDir, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o700 });
  stub('npx', 'printf "%s\\n" "$*" >> calls.log\nprintf "%s\\n" "$FAKE_CLOUDFLARE_HISTORY"');
  stub('curl', 'for url in "$@"; do case "$url" in https://*) printf "%s\\n" "$url" >> calls.log;; esac; done\n' +
    'if [ "$FAKE_RENDER_FAIL" = yes ]; then exit 22; fi\n' +
    'case "$url" in *status=live*) printf "%s\\n" "$FAKE_RENDER_HISTORY";; *) printf "%s\\n" "$FAKE_RENDER_RECENT_HISTORY";; esac');
  const script = fileURLToPath(new URL('./capture-release-versions.sh', import.meta.url));
  return {
    run(target, phase, extras = {}) {
      return spawnSync('/bin/bash', [script, target, phase], {
        cwd, encoding: 'utf8',
        env: {
          PATH: [binDir, process.env.PATH].join(delimiter),
          RELEASE_SHA: release,
          GITHUB_RUN_ID: runId,
          GITHUB_RUN_ATTEMPT: runAttempt,
          RENDER_BACKEND_SERVICE_ID: 'srv-syntheticapi',
          RENDER_ROUTING_SERVICE_ID: 'srv-syntheticoptimizer',
          RENDER_API_KEY: 'synthetic-render-credential',
          FAKE_CLOUDFLARE_HISTORY: JSON.stringify(wranglerRows),
          FAKE_RENDER_HISTORY: JSON.stringify(renderRows), FAKE_RENDER_FAIL: 'no',
          FAKE_RENDER_RECENT_HISTORY: JSON.stringify(renderRows),
          ...extras,
        },
      });
    },
    read: (path) => readFileSync(join(cwd, path), 'utf8'),
    write: (path, value) => writeFileSync(join(cwd, path), value),
    removeFile: (path) => rmSync(join(cwd, path)),
    verify(target, sha = release, id = runId, attempt = runAttempt) {
      return spawnSync(process.execPath, [
        'scripts/rollback-evidence.mjs', '--verify', 'rollback-targets', target, sha, id, attempt,
      ], { cwd, encoding: 'utf8' });
    },
  };
}

for (const [target, phase, evidenceDir, workerEnv] of [
  ['staging', 'before', 'rollback-targets', ' --env staging'],
  ['production', 'after', 'release-evidence', ''],
]) {
  test(`captures sanitized ${target} ${phase} records from the four distinct surfaces`, () => {
    const fixture = captureFixture();
    const result = fixture.run(target, phase, phase === 'before'
      ? { FAKE_RENDER_RECENT_HISTORY: JSON.stringify([{ deploy: { ...renderRows[0].deploy, status: 'build_failed' } }]) }
      : {});
    assert.equal(result.status, 0, result.stderr);
    const renderQuery = phase === 'before' ? 'limit=2&status=live' : 'limit=5';
    assert.deepEqual(fixture.read('calls.log').trim().split('\n'), [
      `wrangler@4.114.0 deployments list --config wrangler.customer.toml${workerEnv} --json`,
      `wrangler@4.114.0 deployments list --config wrangler.staff.toml${workerEnv} --json`,
      `https://api.render.com/v1/services/srv-syntheticapi/deploys?${renderQuery}`,
      `https://api.render.com/v1/services/srv-syntheticoptimizer/deploys?${renderQuery}`,
    ]);
    assert.equal(fixture.read(`${evidenceDir}/release-sha.txt`).trim(), release);
    for (const surface of ['cloudflare', 'cloudflare-staff', 'render-backend', 'render-routing']) {
      const output = fixture.read(`${evidenceDir}/${surface}-${phase}.json`);
      assert.equal(JSON.parse(output)[0].id, surface.startsWith('cloudflare') ? deploymentId : 'dep-candidate1');
      assert.doesNotMatch(output, /example\.invalid|do not copy|synthetic-render-credential/);
    }
  });
}

test('stops before completing the capture on provider failure or malformed response', () => {
  for (const overrides of [
    { FAKE_RENDER_FAIL: 'yes' },
    { FAKE_RENDER_HISTORY: 'malformed do not print', FAKE_RENDER_RECENT_HISTORY: 'malformed do not print' },
  ]) {
    const fixture = captureFixture();
    const result = fixture.run('staging', 'before', overrides);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /malformed do not print|synthetic-render-credential/);
    assert.throws(() => fixture.read('rollback-targets/release-sha.txt'), { code: 'ENOENT' });
    assert.throws(() => fixture.read('rollback-targets/rollback-receipt.json'), { code: 'ENOENT' });
  }
});

test('records and verifies the exact staging run attempt without claiming health or choosing a provider version', () => {
  const f = captureFixture();
  assert.equal(f.run('staging', 'before').status, 0);
  const receipt = JSON.parse(f.read('rollback-targets/rollback-receipt.json'));
  assert.equal(receipt.target, 'staging');
  assert.equal(receipt.attemptedSha, release);
  assert.equal(receipt.runId, runId);
  assert.equal(receipt.runAttempt, runAttempt);
  assert.deepEqual(receipt.files.map(file => file.path), [
    'cloudflare-before.json', 'cloudflare-staff-before.json', 'render-backend-before.json',
    'render-routing-before.json', 'release-sha.txt',
  ]);
  assert.ok(receipt.files.every(file => /^[0-9a-f]{64}$/.test(file.sha256)));
  const verified = f.verify('staging');
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), {
    ok: true, target: 'staging', attemptedSha: release, runId, runAttempt, histories: {
      'cloudflare-before.json': 1, 'cloudflare-staff-before.json': 1,
      'render-backend-before.json': 1, 'render-routing-before.json': 1,
    },
  });
  for (const args of [['production'], ['staging', 'b'.repeat(40)], ['staging', release, '999999'],
    ['staging', release, runId, '2']]) {
    const rejected = f.verify(...args);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
  }
});

test('rejects modified, missing or extra receipt contents without printing untrusted text', () => {
  for (const mode of ['modified', 'missing', 'extra']) {
    const f = captureFixture();
    assert.equal(f.run('production', 'before').status, 0);
    if (mode === 'modified') f.write('rollback-targets/render-backend-before.json', '[{"synthetic-secret-marker":true}]');
    if (mode === 'missing') f.removeFile('rollback-targets/cloudflare-staff-before.json');
    if (mode === 'extra') f.write('rollback-targets/extra.txt', 'synthetic-secret-marker');
    const rejected = f.verify('production');
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.doesNotMatch(rejected.stderr, /synthetic-secret-marker/);
  }
});

test('allows an empty staging bootstrap history as a count, not a rollback target', () => {
  const f = captureFixture();
  assert.equal(f.run('staging', 'before', { FAKE_RENDER_HISTORY: '[]', FAKE_CLOUDFLARE_HISTORY: '[]' }).status, 0);
  const verified = f.verify('staging');
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(Object.values(JSON.parse(verified.stdout).histories), [0, 0, 0, 0]);
});

test('rejects duplicate service IDs and an ambiguous target before contacting providers', () => {
  for (const [target, overrides] of [
    ['staging', { RENDER_ROUTING_SERVICE_ID: 'srv-syntheticapi' }],
    ['staging', { GITHUB_RUN_ATTEMPT: '' }],
    ['preview', {}],
  ]) {
    const fixture = captureFixture();
    assert.notEqual(fixture.run(target, 'before', overrides).status, 0);
    assert.throws(() => fixture.read('calls.log'), { code: 'ENOENT' });
  }
});

test('never seals a filtered Render result with a non-live or ambiguous candidate', () => {
  for (const unsafe of [[{ deploy: { ...renderRows[0].deploy, status: 'build_failed' } }],
    [...renderRows, { deploy: { ...renderRows[0].deploy, id: 'dep-other-live' } }]]) {
    const fixture = captureFixture();
    const result = fixture.run('staging', 'before', { FAKE_RENDER_HISTORY: JSON.stringify(unsafe) });
    assert.notEqual(result.status, 0);
    assert.throws(() => fixture.read('rollback-targets/rollback-receipt.json'), { code: 'ENOENT' });
  }
});
