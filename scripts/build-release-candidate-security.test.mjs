import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('release builder rejects a tracked symlink to an ignored local secret', () => {
  const root = mkdtempSync(join(tmpdir(), 'trovan-candidate-link-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Release test', '-c', 'user.email=release@example.invalid',
      'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
    mkdirSync(join(root, 'backend'), { recursive: true });
    mkdirSync(join(root, 'frontend/src'), { recursive: true });
    mkdirSync(join(root, '.tmp'));
    writeFileSync(join(root, '.gitignore'), 'backend/.env.local\n');
    writeFileSync(join(root, 'backend/.env.local'), 'SYNTHETIC_SECRET_DO_NOT_COPY\n');
    symlinkSync('../../backend/.env.local', join(root, 'frontend/src/release-note.txt'));
    execFileSync('git', ['add', '.gitignore', 'frontend/src/release-note.txt'], { cwd: root });

    const result = spawnSync(process.execPath,
      [resolve('scripts/build-release-candidate.mjs'), '.tmp/candidate'],
      { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0, 'a tracked link must not become a release file');
    assert.match(result.stderr, /symbolic link/i);
    assert.equal(existsSync(join(root, '.tmp/candidate')), false,
      'the builder must reject the source before creating a candidate');
    assert.equal(readFileSync(join(root, 'backend/.env.local'), 'utf8'),
      'SYNTHETIC_SECRET_DO_NOT_COPY\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary source is copied with the exact manifest hash', () => {
  const root = mkdtempSync(join(tmpdir(), 'trovan-candidate-source-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Release test', '-c', 'user.email=release@example.invalid',
      'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
    mkdirSync(join(root, 'frontend/src'), { recursive: true });
    mkdirSync(join(root, '.tmp'));
    const source = 'export const release = "reviewed";\n';
    writeFileSync(join(root, 'frontend/src/App.tsx'), source);
    execFileSync(process.execPath,
      [resolve('scripts/build-release-candidate.mjs'), '.tmp/candidate'], { cwd: root });

    const candidate = join(root, '.tmp/candidate');
    assert.equal(readFileSync(join(candidate, 'frontend/src/App.tsx'), 'utf8'), source);
    const manifest = JSON.parse(readFileSync(join(candidate, 'release-candidate-manifest.json'), 'utf8'));
    assert.deepEqual(manifest.files, [{
      path: 'frontend/src/App.tsx',
      bytes: Buffer.byteLength(source),
      sha256: createHash('sha256').update(source).digest('hex'),
      executable: false,
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release export retains the reviewed lead Worker and SQL migrations without unrelated worker files', () => {
  const root = mkdtempSync(join(tmpdir(), 'trovan-candidate-worker-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Release test', '-c', 'user.email=release@example.invalid',
      'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
    mkdirSync(join(root, '.tmp'));
    mkdirSync(join(root, 'workers/migrations'), { recursive: true });
    const worker = 'export default { fetch() { return new Response(); } };\n';
    const sql = 'CREATE TABLE marketing_leads (id TEXT PRIMARY KEY);\n';
    writeFileSync(join(root, 'wrangler.toml'), 'main = "./workers/site.mjs"\n');
    writeFileSync(join(root, 'workers/site.mjs'), worker);
    writeFileSync(join(root, 'workers/migrations/0001_marketing_leads.sql'), sql);
    writeFileSync(join(root, 'workers/.env.local'), 'SYNTHETIC_SECRET_DO_NOT_COPY\n');
    writeFileSync(join(root, 'workers/scratch.txt'), 'Do not ship.\n');
    execFileSync(process.execPath,
      [resolve('scripts/build-release-candidate.mjs'), '.tmp/candidate'], { cwd: root });
    const candidate = join(root, '.tmp/candidate');
    assert.equal(readFileSync(join(candidate, 'workers/site.mjs'), 'utf8'), worker);
    assert.equal(readFileSync(join(candidate, 'workers/migrations/0001_marketing_leads.sql'), 'utf8'), sql);
    assert.equal(existsSync(join(candidate, 'workers/.env.local')), false);
    assert.equal(existsSync(join(candidate, 'workers/scratch.txt')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
