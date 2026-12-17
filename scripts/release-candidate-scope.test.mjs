import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { load } from 'js-yaml';

test('CI whitespace check covers the committed PR patch even when the checkout is clean', () => {
  const root = mkdtempSync(join(tmpdir(), 'trovan-ci-whitespace-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Release fixture',
      '-c', 'user.email=release@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
    const commit = (name, contents) => {
      writeFileSync(join(root, name), contents);
      git('add', '--', name);
      git('commit', '-qm', 'synthetic ' + name);
      return git('rev-parse', 'HEAD').trim();
    };
    const ci = load(readFileSync(new URL('../.github/workflows/ci-cd.yml', import.meta.url), 'utf8'));
    const steps = ci.jobs['release-gate'].steps;
    const step = steps.find(item => item.name === 'Check patch whitespace');
    const check = (base) => spawnSync('/bin/bash', ['-e', '-c', step.run], {
      cwd: root, env: { ...process.env, RELEASE_BASE_SHA: base }, encoding: 'utf8',
    });
    git('init', '-q');
    const baseline = commit('baseline.txt', 'baseline\n');
    const bad = commit('bad.txt', 'committed trailing whitespace \n');
    commit('last.txt', 'clean latest commit\n');
    assert.equal(git('status', '--porcelain'), '');
    const rejected = check(baseline);
    assert.notEqual(rejected.status, 0, rejected.stdout + rejected.stderr);
    assert.match(rejected.stdout + rejected.stderr, /bad\.txt:1: trailing whitespace/);
    assert.equal(check(bad).status, 0);
    assert.notEqual(check('invalid-base').status, 0);
    commit('bad-last.txt', 'manual run must check its parent \n');
    for (const missing of ['', '0'.repeat(40)]) {
      const fallback = check(missing);
      assert.notEqual(fallback.status, 0);
      assert.match(fallback.stdout + fallback.stderr, /bad-last\.txt:1: trailing whitespace/);
    }
    const scope = steps.find(item => item.name === 'Exclude generated audit and QA artifacts');
    assert.equal(step.env.RELEASE_BASE_SHA, scope.env.RELEASE_BASE_SHA);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a clean source diff cannot hide inherited tracked browser output', () => {
  const root = mkdtempSync(join(tmpdir(), 'trovan-inherited-browser-output-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Release fixture',
    '-c', 'user.email=release@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
  const check = () => spawnSync(process.execPath,
    [resolve('scripts/release-candidate-check.mjs'), 'HEAD^'], { cwd: root, encoding: 'utf8' });
  const artifact = 'frontend/test-results/old run/.last-run.json';
  try {
    git('init', '-q');
    mkdirSync(join(root, artifact, '..'), { recursive: true });
    writeFileSync(join(root, artifact), '{"status":"failed"}\n');
    git('add', '--', artifact);
    git('commit', '-qm', 'baseline with generated output');
    mkdirSync(join(root, 'e2e'));
    writeFileSync(join(root, 'e2e', 'dispatch.spec.ts'), '// browser source must remain allowed\n');
    git('add', '--', 'e2e/dispatch.spec.ts');
    git('commit', '-qm', 'candidate keeps the generated file unchanged');
    assert.equal(git('diff', '--name-only', 'HEAD^...HEAD').trim(), 'e2e/dispatch.spec.ts');
    const rejected = check();
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stderr, /frontend\/test-results\/old run\/\.last-run\.json/);

    // Only drop it from this disposable release index. Its local bytes remain intact.
    git('rm', '--cached', '-q', '--', artifact);
    // An ignored local output must not enter or block a clean release.
    writeFileSync(join(root, '.gitignore'), 'test-results/\nplaywright-report/\n');
    git('add', '--', '.gitignore');
    git('commit', '-qm', 'candidate excludes browser output');
    assert.ok(existsSync(join(root, artifact)));
    const accepted = check();
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release copy retains application assets and runbooks but excludes secrets and generated evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'trovan-release-scope-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Release test', '-c', 'user.email=release@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
    const keep = ['package.json', '.dockerignore', 'wrangler.staff.toml', 'wrangler.website-lead-bridge.staging.toml',
      'frontend/.env.example', 'frontend/src/App.tsx',
      'frontend/public/brand/logo.svg', 'frontend/public/marketing/tour.webp',
      'backend/src/database/migrations/example.ts', 'docs/runbooks/migration-recovery.md',
      'docs/launch/pilot-planner-preview.md', 'e2e/example.spec.ts',
      'workers/site.mjs', 'workers/website-lead-readback.mjs', 'workers/migration-drafts/0002_website_lead_close_audit.sql.draft'];
    const exclude = ['backend/.env', 'backend/.env.staging', 'backend/private.pem',
      'docs/audits/2026/report.md', 'docs/portal-concepts-20260908/mockup.png',
      'docs/mockups/staff-operations/overview.html', 'docs/mockups/staff-operations/overview-desktop.png',
      'docs/GPT6_TROVAN_VALIDATION_REPORT.md', 'docs/launch/pilot-planner-preview-review.md',
      'audit/screenshot.png', 'tmp/capture.png',
      'frontend/.tmp/playwright-preview-5185/index.html', 'workers/lead-receipts-dump.json',
      'workers/migration-drafts/unrelated.sql'];
    for (const path of [...keep, ...exclude]) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), 'synthetic fixture');
    }
    mkdirSync(join(root, '.tmp'));
    execFileSync(process.execPath, [resolve('scripts/build-release-candidate.mjs'), '.tmp/candidate'], { cwd: root });
    for (const path of keep) assert.ok(existsSync(join(root, '.tmp/candidate', path)), path);
    for (const path of exclude) assert.equal(existsSync(join(root, '.tmp/candidate', path)), false, path);
    const candidate = join(root, '.tmp/candidate');
    execFileSync(process.execPath, [resolve('scripts/release-candidate-check.mjs'), '--directory', candidate]);
    const forcedPreview = join(candidate, 'frontend/.tmp/playwright-preview-5185/index.html');
    mkdirSync(join(forcedPreview, '..'), { recursive: true });
    writeFileSync(forcedPreview, 'forced generated fixture');
    writeFileSync(join(candidate, 'docs/launch/pilot-planner-preview-review.md'), 'forced review fixture');
    const rejected = spawnSync(process.execPath,
      [resolve('scripts/release-candidate-check.mjs'), '--directory', candidate],
      { encoding: 'utf8' });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /frontend\/\.tmp\/playwright-preview-5185\/index\.html/);
    assert.match(rejected.stderr, /docs\/launch\/pilot-planner-preview-review\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
