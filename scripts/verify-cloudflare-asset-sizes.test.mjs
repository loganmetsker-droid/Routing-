import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { verifyCloudflareAssetSizes } from './verify-cloudflare-asset-sizes.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'trovan-asset-sizes-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('accepts the documented boundary and rejects a byte over even in unreferenced nested media', (t) => {
  const root = fixture(t);
  const file = join(root, 'nested', 'unreferenced.mp4');
  mkdirSync(join(root, 'nested'));
  writeFileSync(file, '');
  truncateSync(file, 26_214_400);
  assert.equal(verifyCloudflareAssetSizes(root), 1);
  truncateSync(file, 26_214_401);
  assert.throws(() => verifyCloudflareAssetSizes(root), /nested\/unreferenced\.mp4.*26214401 bytes.*26214400/);
  symlinkSync(file, join(root, 'do-not-follow'));
  assert.throws(() => verifyCloudflareAssetSizes(root), /do-not-follow.*not a link/);
});

test('build check fails if either artifact is absent, empty, or oversized', (t) => {
  const root = fixture(t);
  const customer = join(root, 'customer');
  const staff = join(root, 'staff');
  mkdirSync(customer);
  writeFileSync(join(customer, 'index.html'), '<title>Customer</title>');
  const script = fileURLToPath(new URL('./verify-cloudflare-asset-sizes.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script, customer, staff], { encoding: 'utf8' });
  assert.equal(run().status, 1);
  mkdirSync(staff);
  assert.match(run().stderr, /no regular assets/);
  const html = join(staff, 'index.html');
  writeFileSync(html, '<title>Staff</title>');
  assert.equal(run().status, 0);
  truncateSync(html, 26_214_401);
  const oversized = run();
  assert.equal(oversized.status, 1);
  assert.match(oversized.stderr, /staff.*index\.html.*26214401 bytes/);
});

test('CI and promotion check the exact Wrangler assets after build and before provider operations', () => {
  for (const [file, job, buildStep] of [
    ['ci-cd.yml', 'release-gate', 'Build separate staff portal and verify artifact isolation'],
    ['release.yml', 'promote', 'Prove frontend artifact separation'],
  ]) {
    const workflow = load(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8'));
    const steps = workflow.jobs[job].steps;
    const gate = steps.findIndex(step => step.name === 'Verify Cloudflare static asset limits');
    const build = steps.findIndex(step => step.name === buildStep);
    assert.ok(build >= 0 && gate > build, file);
    assert.equal(steps[gate].if, undefined);
    assert.equal(steps[gate].run, 'node scripts/verify-cloudflare-asset-sizes.mjs frontend/dist frontend/dist-staff');
    if (job === 'promote') {
      assert.ok(gate < steps.findIndex(step => step.name === 'Capture current provider versions'));
    }
  }
});
