import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestName, readReleaseFile, releaseContentDigest } from './release-candidate-integrity.mjs';

const buildScript = fileURLToPath(new URL('./build-release-candidate.mjs', import.meta.url));
const checkScript = fileURLToPath(new URL('./release-candidate-check.mjs', import.meta.url));

function fixture(t) {
  const scratch = mkdtempSync(join(tmpdir(), 'trovan-release-integrity-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'source');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Release test', '-c', 'user.email=release@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'reviewed\n');
  writeFileSync(join(root, 'scripts/run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const run = (script, ...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  const candidate = (name) => join(root, '.tmp', name);
  return {
    scratch,
    root,
    build: (name) => run(buildScript, '.tmp/' + name),
    buildChecked(name) {
      const result = this.build(name);
      assert.equal(result.status, 0, result.stderr);
      return candidate(name);
    },
    check: (name, ...options) => run(checkScript, '--directory', candidate(name), ...options),
  };
}
const readManifest = (dir) => JSON.parse(readFileSync(join(dir, manifestName), 'utf8'));

test('independent exports produce identical content digests and pass pinned verification', (t) => {
  const repo = fixture(t);
  const first = readManifest(repo.buildChecked('first'));
  const second = readManifest(repo.buildChecked('second'));
  assert.equal(first.schemaVersion, 2);
  assert.equal(first.contentSha256, second.contentSha256);
  assert.deepEqual(first.files.map(({ path, executable }) => [path, executable]),
    [['README.md', false], ['scripts/run.sh', true]]);
  const result = repo.check('second', '--expected-content-sha256', first.contentSha256);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp('Release content verified: ' + first.contentSha256));
});

for (const [name, tamper, message] of [
  ['changed bytes', (dir) => writeFileSync(join(dir, 'README.md'), 'replaced\n'), /does not match its manifest/],
  ['missing file', (dir) => unlinkSync(join(dir, 'README.md')), /inventory does not match/],
  ['extra file', (dir) => writeFileSync(join(dir, 'extra.txt'), 'extra\n'), /inventory does not match/],
  ['empty directory', (dir) => mkdirSync(join(dir, 'spare')), /empty directory/],
  ['different executable flag', (dir) => chmodSync(join(dir, 'scripts/run.sh'), 0o644), /does not match its manifest/],
  ['nested symbolic link', (dir) => symlinkSync('scripts', join(dir, 'linked')), /symbolic link/],
  ['path traversal in a manifest entry', (dir) => {
    const manifest = readManifest(dir);
    manifest.files[0].path = '../outside';
    writeFileSync(join(dir, manifestName), JSON.stringify(manifest));
  }, /Invalid relative release file path/],
]) {
  test('strict verification rejects ' + name, (t) => {
    const repo = fixture(t);
    tamper(repo.buildChecked('candidate'));
    const result = repo.check('candidate', '--verify-integrity');
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  });
}

test('a coherently resealed export does not pass against the previous digest', (t) => {
  const repo = fixture(t);
  const dir = repo.buildChecked('candidate');
  const manifest = readManifest(dir);
  const reviewedDigest = manifest.contentSha256;
  writeFileSync(join(dir, 'README.md'), 'replaced\n');
  manifest.files[0] = readReleaseFile(dir, 'README.md').entry;
  manifest.contentSha256 = releaseContentDigest(manifest.files);
  writeFileSync(join(dir, manifestName), JSON.stringify(manifest));
  const unpinned = repo.check('candidate', '--verify-integrity');
  assert.equal(unpinned.status, 0, unpinned.stderr);
  const pinned = repo.check('candidate', '--expected-content-sha256', reviewedDigest);
  assert.equal(pinned.status, 1);
  assert.match(pinned.stderr, /does not match the expected digest/);
});

test('export does not write through a symlinked scratch directory', (t) => {
  const repo = fixture(t);
  const other = join(repo.scratch, 'elsewhere');
  mkdirSync(other);
  symlinkSync(other, join(repo.root, '.tmp'));
  const result = repo.build('candidate');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /destination parent.+symbolic link/i);
  assert.equal(existsSync(join(other, 'candidate')), false);
});
