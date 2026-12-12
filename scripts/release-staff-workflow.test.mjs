import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { load } from 'js-yaml';

const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const steps = workflow.jobs.promote.steps;
const byName = (name) => steps.find((step) => step.name === name);

const sha = 'a'.repeat(40);
const deployOnly = "steps.release_plan.outputs.deploy == 'true'";
const verifyStage = "steps.release_plan.outputs.verify_staging == 'true'";

function releasePlan(target, mode, pin = sha, releaseSha = sha) {
  const planner = steps.find((step) => step.id === 'release_plan');
  assert.ok(planner, 'first activation cannot use the existing one-pass workflow');
  const scratch = mkdtempSync(join(tmpdir(), 'trovan-stage-plan-'));
  const output = join(scratch, 'output');
  try {
    const result = spawnSync('bash', ['-eu', '-c', planner.run], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, RELEASE_SHA: releaseSha,
        RELEASE_TARGET: target, STAGING_MODE: mode, INITIAL_ACTIVATION_SHA: pin },
    });
    assert.ifError(result.error);
    return {
      status: result.status,
      stderr: result.stderr,
      outputs: existsSync(output) ? Object.fromEntries(readFileSync(output, 'utf8').trim()
        .split('\n').map((line) => line.split('='))) : null,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('first activation requires an independently pinned SHA and is not available in production', () => {
  const input = workflow.on.workflow_dispatch.inputs.staging_mode;
  assert.equal(input.default, 'deploy-and-verify');
  assert.deepEqual(input.options, ['deploy-and-verify', 'activate', 'verify-running']);
  for (const args of [['staging', 'activate', ''], ['staging', 'activate', 'b'.repeat(40)],
    ['production', 'activate'], ['production', 'verify-running'], ['preview', 'deploy-and-verify'],
    ['staging', 'unknown'], ['staging', '', sha], ['staging', 'activate', sha, 'short']]) {
    const plan = releasePlan(...args);
    assert.equal(plan.status, 1, args.slice(0, 2).join(' '));
    assert.equal(plan.outputs, null);
  }
});

test('activation deploys with protections but cannot run fixture tests or attest a verified staging SHA', () => {
  assert.deepEqual(releasePlan('staging', 'activate').outputs, { deploy: 'true', verify_staging: 'false' });
  assert.deepEqual(releasePlan('staging', 'verify-running', '').outputs, { deploy: 'false', verify_staging: 'true' });
  assert.deepEqual(releasePlan('staging', 'deploy-and-verify', '').outputs, { deploy: 'true', verify_staging: 'true' });
  assert.deepEqual(releasePlan('production', 'deploy-and-verify', '').outputs, { deploy: 'true', verify_staging: 'false' });
  for (const name of ['Capture current provider versions', 'Upload rollback targets before deploying',
    'Deploy Render services at exact SHA', 'Deploy customer Cloudflare assets',
    'Deploy staff Cloudflare assets', 'Save deployed evidence']) {
    assert.equal(byName(name).if, deployOnly, name);
  }
  for (const name of ['Require hosted WorkOS browser inputs', 'Require strict staging smoke inputs before deployment',
    'Run strict staging smoke', 'Install hosted browser', 'Run authenticated hosted Playwright gate',
    'Run hosted staff WorkOS gate', 'Reconfirm staging identity after hosted tests', 'Record verified staging SHA']) {
    assert.equal(byName(name).if, verifyStage, name);
  }
  for (const name of ['Require reviewed SHA and successful release CI', 'Wait for immutable release health',
    'Prove exact SHA on every deployed surface', 'Prove deployed HTML and frontend assets match the exact build']) {
    assert.equal(byName(name).if, undefined, name);
  }
  assert.equal(byName('Require protected staging service probe inputs').if, "inputs.target == 'staging'");
  assert.equal(byName('Verify the isolated callback boundary before provider smoke').if, "inputs.target == 'staging'");
  assert.equal(steps.find((step) => step.id === 'release_plan').env.INITIAL_ACTIVATION_SHA,
    "${{ inputs.target == 'staging' && vars.TROVAN_STAGING_INITIAL_ACTIVATION_SHA || '' }}");
});

test('retains pre-release rollback targets before the first provider write', () => {
  const capture = byName('Capture current provider versions');
  const retained = byName('Upload rollback targets before deploying');
  assert.ok(retained, 'rollback evidence must be durable before promotion can fail or be canceled');
  assert.ok(steps.indexOf(capture) < steps.indexOf(retained));
  assert.match(retained.uses, /^actions\/upload-artifact@/);
  assert.match(retained.with.name, /inputs\.target.*rollback.*inputs\.release_sha.*github\.run_attempt/);
  assert.deepEqual(retained.with.path.trim().split('\n'), [
    'rollback-targets/rollback-receipt.json',
    'rollback-targets/release-sha.txt',
    'rollback-targets/cloudflare-before.json',
    'rollback-targets/cloudflare-staff-before.json',
    'rollback-targets/render-backend-before.json',
    'rollback-targets/render-routing-before.json',
  ]);
  assert.equal(retained.with['if-no-files-found'], 'error');
  assert.equal(retained.if, deployOnly);
  assert.equal(retained['continue-on-error'], undefined);
  for (const name of ['Deploy Render services at exact SHA', 'Deploy customer Cloudflare assets',
    'Deploy staff Cloudflare assets']) {
    const deployment = byName(name);
    assert.ok(steps.indexOf(retained) < steps.indexOf(deployment));
    assert.doesNotMatch(deployment.if || '', /always\(|failure\(|cancelled\(/);
  }
  assert.equal(byName('Upload release evidence').if, undefined);
});

test('staff release shares the protected SHA and environment but has a separate Worker', () => {
  assert.equal(workflow.jobs.promote.environment, '${{ inputs.target }}');
  for (const target of ['staging', 'production']) {
    const build = byName(`Build exact staff ${target} frontend`);
    assert.equal(build.if, `inputs.target == '${target}'`);
    assert.equal(build.env.VITE_RELEASE_SHA, '${{ inputs.release_sha }}');
    assert.equal(build.env.VITE_REST_API_URL, '${{ vars.BACKEND_URL }}');
    assert.equal(build.env.VITE_AUTH_BYPASS, 'false');
    assert.equal(build.env.VITE_MOCK_PREVIEW, 'false');
    assert.ok(steps.indexOf(build) < steps.indexOf(byName('Deploy staff Cloudflare assets')));
  }
  assert.match(byName('Deploy staff Cloudflare assets').run, /wrangler\.staff\.toml/);
  assert.match(byName('Prove exact SHA on every deployed surface').env.STAFF_FRONTEND_URL, /STAFF_FRONTEND_URL/);
  assert.match(byName('Capture current provider versions').run, /capture-release-versions\.sh.* before$/);
  assert.match(byName('Save deployed evidence').run, /capture-release-versions\.sh.* after$/);
  assert.ok(steps.indexOf(byName('Prove frontend artifact separation')) < steps.indexOf(byName('Deploy staff Cloudflare assets')));
  assert.ok(steps.indexOf(byName('Require reviewed staff origin')) < steps.indexOf(byName('Deploy staff Cloudflare assets')));
});

test('production requires the exact SHA recorded only after staging verification succeeds', () => {
  const gate = byName('Require successful staging deployment for production');
  const record = byName('Record verified staging SHA');
  assert.equal(gate.if, "inputs.target == 'production'");
  assert.equal(record.if, verifyStage);
  assert.equal(gate.id, 'verified_staging');
  assert.equal(gate.env.GITHUB_TOKEN, '${{ github.token }}');
  assert.match(gate.run, /node scripts\/verify-staging-attestation\.mjs/);
  assert.match(gate.run, /\$GITHUB_OUTPUT/);
  assert.ok(steps.indexOf(gate) < steps.indexOf(byName('Checkout exact release SHA')));
  assert.equal(byName('Require current operations and approval evidence').env.VERIFIED_STAGING_RUN_URL,
    '${{ steps.verified_staging.outputs.run_url }}');
  assert.equal(record.env.EVIDENCE_ARTIFACT_ID, '${{ steps.release_evidence.outputs.artifact-id }}');
  assert.equal(record.env.STAGING_MODE, '${{ inputs.staging_mode }}');
  assert.equal(byName('Upload release evidence').id, 'release_evidence');
  assert.match(record.run, /trovan-staging-verified/);
  assert.match(record.run, /trovan:verified-release/);
  assert.match(record.run, /RELEASE_SHA/);
  assert.match(record.run, /payload:.*runId.*runAttempt.*artifactId.*mode/);
  assert.match(record.run, /log_url:/);
  assert.ok(steps.indexOf(record) > steps.indexOf(byName('Upload release evidence')));
});

test('staging uses a fresh one-shot identity check immediately before recording a verified SHA', () => {
  const initial = byName('Prove exact SHA on every deployed surface');
  const last = byName('Reconfirm staging identity after hosted tests');
  const record = byName('Record verified staging SHA');
  assert.ok(last, 'a pre-smoke identity check cannot verify the running build after smoke');
  assert.equal(last.if, verifyStage);
  assert.equal(last.run, 'npm run release:verify-identity -- --once');
  assert.deepEqual(last.env, initial.env);
  assert.equal(last['continue-on-error'], undefined);
  assert.equal(last.env.GH_TOKEN, undefined);
  assert.equal(record.env.TROVAN_STAGING_ACCESS_CLIENT_SECRET, undefined);
  for (const stage of ['Run strict staging smoke', 'Run authenticated hosted Playwright gate',
    'Run hosted staff WorkOS gate', 'Upload release evidence']) {
    assert.ok(steps.indexOf(byName(stage)) < steps.indexOf(last), stage);
  }
  assert.equal(steps.indexOf(record) - steps.indexOf(last), 1);
});

test('staging preflights both WorkOS browser gates before provider changes and requires both results', () => {
  const preflight = byName('Require hosted WorkOS browser inputs');
  const customer = byName('Run authenticated hosted Playwright gate');
  const staff = byName('Run hosted staff WorkOS gate');
  const record = byName('Record verified staging SHA');
  assert.ok(preflight, 'required WorkOS inputs must be checked before staging deployment');
  assert.ok(staff, 'staff WorkOS sign-in must be independently exercised');
  for (const step of [preflight, customer, staff]) {
    assert.equal(step.if, verifyStage);
    assert.equal(step.env.PLAYWRIGHT_SKIP_WEBSERVER, 'true');
    assert.equal(step.env.PLAYWRIGHT_BASE_URL, '${{ vars.FRONTEND_URL }}');
    assert.equal(step.env.LAUNCH_AUDIT_API_URL, '${{ vars.BACKEND_URL }}');
    assert.ok(steps.indexOf(step) < steps.indexOf(record));
    assert.notEqual(step['continue-on-error'], true);
  }
  for (const name of ['Deploy Render services at exact SHA', 'Deploy customer Cloudflare assets',
    'Deploy staff Cloudflare assets']) {
    assert.ok(steps.indexOf(preflight) < steps.indexOf(byName(name)));
  }
  for (const step of [preflight, customer]) {
    assert.equal(step.env.WORKOS_TEST_AUTH_ORIGIN, '${{ vars.WORKOS_TEST_AUTH_ORIGIN }}');
    assert.equal(step.env.STAGING_EXPIRED_AUTH_TOKEN, '${{ secrets.STAGING_EXPIRED_AUTH_TOKEN }}');
    assert.equal(step.env.WORKOS_TEST_EMAIL, '${{ secrets.WORKOS_TEST_EMAIL }}');
    assert.equal(step.env.WORKOS_TEST_PASSWORD, '${{ secrets.WORKOS_TEST_PASSWORD }}');
  }
  for (const step of [preflight, staff]) {
    assert.equal(step.env.STAFF_FRONTEND_URL, '${{ vars.STAFF_FRONTEND_URL }}');
    assert.equal(step.env.STAFF_WORKOS_TEST_AUTH_ORIGIN, '${{ vars.STAFF_WORKOS_TEST_AUTH_ORIGIN }}');
    assert.equal(step.env.STAFF_WORKOS_TEST_EMAIL, '${{ secrets.STAFF_WORKOS_TEST_EMAIL }}');
    assert.equal(step.env.STAFF_WORKOS_TEST_PASSWORD, '${{ secrets.STAFF_WORKOS_TEST_PASSWORD }}');
    assert.equal(step.env.LAUNCH_AUDIT_AUTH_TOKEN, '${{ secrets.STAGING_AUTH_TOKEN }}');
    assert.equal(step.env.STAGING_DRIVER_AUTH_TOKEN, '${{ secrets.STAGING_DRIVER_AUTH_TOKEN }}');
  }
  assert.equal(customer.env.TROVAN_REQUIRE_HOSTED_CUSTOMER_WORKOS, 'true');
  assert.equal(staff.env.TROVAN_REQUIRE_HOSTED_STAFF_WORKOS, 'true');
  assert.equal(customer.env.STAFF_WORKOS_TEST_PASSWORD, undefined);
  assert.equal(staff.env.WORKOS_TEST_PASSWORD, undefined);
  assert.match(preflight.run, /node scripts\/verify-hosted-workos-config\.mjs/);
  for (const step of [preflight, customer, staff]) {
    assert.equal(step.env.TROVAN_RELEASE_TARGET, '${{ inputs.target }}');
    assert.equal(step.env.TROVAN_STAGING_ACCESS_ORIGINS, '${{ vars.TROVAN_STAGING_ACCESS_ORIGINS }}');
    assert.equal(step.env.STAGING_FIXTURE_PRIMARY_ORG_ID, '${{ vars.STAGING_FIXTURE_PRIMARY_ORG_ID }}');
  }
  for (const step of [preflight, customer]) {
    assert.equal(step.env.TROVAN_REQUIRE_HOSTED_PERSISTENCE, 'true');
    assert.equal(step.env.RELEASE_SHA, '${{ inputs.release_sha }}');
    assert.equal(step.env.TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES, '${{ vars.TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES }}');
  }
  assert.equal(customer.run, 'npm run test:e2e -- e2e/workos-hosted.spec.ts e2e/live-persistence.spec.ts --project=chromium');
  assert.match(staff.run, /e2e\/workos-staff-hosted\.spec\.ts/);

  const ci = load(readFileSync(new URL('../.github/workflows/ci-cd.yml', import.meta.url), 'utf8'));
  const fullLocalSuite = ci.jobs['release-gate'].steps.find(step => step.name === 'Run full Playwright suite');
  assert.equal(fullLocalSuite.run.trim().split('\n').at(-1), 'npm run test:e2e -- --project=chromium --retries=0');
});
