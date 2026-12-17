import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { verifyReleaseShaProvenance } from './verify-release-sha-provenance.mjs';

const releaseSha = 'a'.repeat(40);
const mainHead = 'b'.repeat(40);
const repository = 'trovan/routing';
const runId = 42;
const runAttempt = 2;
const base = `repos/${repository}`;
const runsPath = `${base}/actions/workflows/ci-cd.yml/runs?branch=main&event=push&head_sha=${releaseSha}&status=success&per_page=100`;
const attemptPath = `${base}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100`;
const requiredSteps = [
  'Exclude generated audit and QA artifacts', 'Require zero high or critical advisories',
  'Check patch whitespace', 'Build workspace', 'Verify raw website and login metadata',
  'Build the Render backend image from monorepo root', 'Check the packaged backend runtime',
  'Build separate staff portal and verify artifact isolation', 'Verify Cloudflare static asset limits',
  'Lint frontend', 'Test backend', 'Test frontend', 'Test release and smoke contracts',
  'Verify migrations from an empty database', 'Verify isolated real persistence and tenant boundary',
  'Test routing service', 'Verify workflows in the separate staff build',
  'Verify scoped staff support against a loopback fixture',
  'Verify public lead intake in the production build', 'Run isolated driver browser gate',
  'Run full Playwright suite',
];

function completedJob(overrides = {}) {
  return { total_count: 1, jobs: [{
    name: 'Build, Test, Security, And E2E', head_sha: releaseSha, run_id: runId,
    run_attempt: runAttempt, status: 'completed', conclusion: 'success',
    steps: requiredSteps.map((name, index) => ({ name, number: index + 1,
      status: 'completed', conclusion: 'success' })),
    ...overrides,
  }] };
}

function fixture(overrides = {}) {
  const responses = new Map([
    [`${base}/branches/main`, { name: 'main', protected: true, commit: { sha: mainHead } }],
    [runsPath, { workflow_runs: [{ id: runId, head_sha: releaseSha, head_branch: 'main',
      event: 'push', run_attempt: runAttempt, status: 'completed', conclusion: 'success' }] }],
    [attemptPath, completedJob()],
  ]);
  for (const [path, value] of Object.entries(overrides.responses || {})) responses.set(path, value);
  const calls = [];
  const getJson = async (path) => {
    calls.push(path);
    if (!responses.has(path)) throw new Error(`Unexpected GitHub API path: ${path}`);
    return responses.get(path);
  };
  const git = (args) => {
    calls.push(`git ${args.join(' ')}`);
    if (args[0] === 'rev-parse') return overrides.checkedOutSha || mainHead;
    if (args[0] === 'merge-base' && overrides.ancestor === false) throw new Error('not an ancestor');
    return '';
  };
  return { calls, getJson, git };
}

test('approved protected-main SHA requires the exact successful push release job', async () => {
  const helpers = fixture();
  const result = await verifyReleaseShaProvenance({ releaseSha, repository, ...helpers });
  assert.deepEqual(result, { releaseSha, mainHead, runId, runAttempt });
  assert.deepEqual(helpers.calls, [
    `${base}/branches/main`, 'git rev-parse HEAD',
    `git merge-base --is-ancestor ${releaseSha} ${mainHead}`, runsPath, attemptPath,
  ]);
});

test('a successful job without completed steps cannot release a commit', async () => {
  const steps = completedJob().jobs[0].steps;
  const target = 'Run isolated driver browser gate';
  for (const updated of [
    steps.filter(step => step.name !== target),
    steps.map(step => step.name === target ? { ...step, conclusion: 'skipped' } : step),
    steps.map(step => step.name === target ? { ...step, status: 'in_progress' } : step),
    [...steps, steps.find(step => step.name === target)],
  ]) {
    const jobs = completedJob({ steps: updated });
    const helpers = fixture({ responses: { [attemptPath]: jobs } });
    await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...helpers }), /Run isolated driver browser gate/);
  }
});

test('a successful job cannot release with a skipped dedicated browser gate', async () => {
  for (const target of [
    'Verify workflows in the separate staff build',
    'Verify scoped staff support against a loopback fixture',
    'Verify public lead intake in the production build',
  ]) {
    const steps = completedJob().jobs[0].steps.map(step => step.name === target
      ? { ...step, conclusion: 'skipped' } : step);
    const helpers = fixture({ responses: { [attemptPath]: completedJob({ steps }) } });
    await assert.rejects(
      verifyReleaseShaProvenance({ releaseSha, repository, ...helpers }),
      { message: `Missing successful required release CI step: ${target}` },
    );
  }
});

test('a different run attempt, incomplete job response or reversed browser jobs cannot release', async () => {
  const steps = completedJob().jobs[0].steps;
  const candidates = [
    [completedJob({ run_attempt: 1 }), /exact commit and CI attempt/],
    [{ ...completedJob(), total_count: 2 }, /incomplete.*CI attempt/],
    [completedJob({ steps: steps.map(step => step.name === 'Run full Playwright suite'
      ? { ...step, number: 1 } : step) }), /must precede/],
  ];
  for (const [jobs, reason] of candidates) {
    const helpers = fixture({ responses: { [attemptPath]: jobs } });
    await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...helpers }), reason);
  }
});

test('unprotected main and unrelated SHA fail before checking CI', async () => {
  const unprotected = fixture({ responses: { [`${base}/branches/main`]:
    { name: 'main', protected: false, commit: { sha: mainHead } } } });
  await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...unprotected }), /protected main/);
  assert.deepEqual(unprotected.calls, [`${base}/branches/main`]);

  const unrelated = fixture({ ancestor: false });
  await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...unrelated }), /ancestor of protected main/);
  assert.equal(unrelated.calls.includes(runsPath), false);
});

test('stale main checkout, PR-only CI, and failed release job are rejected', async () => {
  const stale = fixture({ checkedOutSha: 'c'.repeat(40) });
  await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...stale }), /Trusted checkout/);
  assert.equal(stale.calls.includes(runsPath), false);

  const prOnly = fixture({ responses: { [runsPath]: { workflow_runs: [{ id: runId,
    head_sha: releaseSha, head_branch: 'main', event: 'pull_request',
    status: 'completed', conclusion: 'success' }] } } });
  await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...prOnly }), /successful push release gate/);
  assert.equal(prOnly.calls.includes(attemptPath), false);

  const failedJob = fixture({ responses: { [attemptPath]: completedJob({ conclusion: 'failure' }) } });
  await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...failedJob }), /successful release-gate job/);

  const otherCommit = fixture({ responses: { [attemptPath]: completedJob({ head_sha: 'c'.repeat(40) }) } });
  await assert.rejects(verifyReleaseShaProvenance({ releaseSha, repository, ...otherCommit }), /exact commit/);
});

test('privileged release workflow checks provenance before untrusted checkout and secrets', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.promote.steps;
  const trustedCheckout = steps.findIndex((step) => step.name === 'Checkout protected main for provenance');
  const preflight = steps.findIndex((step) => step.name === 'Require reviewed SHA and successful release CI');
  const releaseCheckout = steps.findIndex((step) => step.name === 'Checkout exact release SHA');
  const secretStep = steps.findIndex((step) => step.name === 'Require current operations and approval evidence');
  assert.equal(workflow.permissions.actions, 'read');
  assert.equal(steps[trustedCheckout].with.ref, 'main');
  assert.equal(steps[trustedCheckout].with['fetch-depth'], 0);
  assert.match(steps[preflight].run, /verify-release-sha-provenance\.mjs/);
  assert.ok(0 <= trustedCheckout && trustedCheckout < preflight && preflight < releaseCheckout);
  assert.ok(releaseCheckout < secretStep);

  const ci = load(readFileSync(new URL('../.github/workflows/ci-cd.yml', import.meta.url), 'utf8'));
  assert.ok(ci.on.push.branches.includes('main'));
  assert.equal(ci.jobs['release-gate'].name, 'Build, Test, Security, And E2E');
  for (const name of requiredSteps) {
    const step = ci.jobs['release-gate'].steps.filter(item => item.name === name);
    assert.equal(step.length, 1, name);
    assert.equal(step[0].if, undefined, name);
    assert.equal(step[0]['continue-on-error'], undefined, name);
  }
});

test('the release job runs staff workflows and production site parity with their required local fixtures', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/ci-cd.yml', import.meta.url), 'utf8'));
  const steps = ci.jobs['release-gate'].steps;
  const step = name => {
    const match = steps.find(item => item.name === name);
    assert.ok(match, name);
    return match;
  };
  const built = step('Verify workflows in the separate staff build');
  const support = step('Verify scoped staff support against a loopback fixture');
  const publicSite = step('Verify public lead intake in the production build');
  const full = step('Run full Playwright suite');
  for (const item of [built, support, publicSite]) {
    assert.ok(steps.indexOf(item) < steps.indexOf(full));
    assert.match(item.run, /PLAYWRIGHT_SKIP_WEBSERVER=true/);
    assert.match(item.run, /--retries=0/);
  }
  for (const suite of ['brand', 'navigation', 'service-access', 'evaluation-controls', 'marketing', 'pilot-terms', 'revenue-overview']) {
    assert.ok(built.run.includes(`e2e/staff-${suite}.spec.ts`), suite);
  }
  for (const suite of ['read', 'acknowledge', 'driver-assignment']) {
    assert.ok(support.run.includes(`e2e/staff-support-${suite}.spec.ts`), suite);
  }
  assert.match(built.run, /vite\.js preview --config vite\.staff\.config\.ts --host 127\.0\.0\.1/);
  assert.match(support.run, /vite\.js dev --config vite\.staff\.config\.ts --host 127\.0\.0\.1/);
  assert.doesNotMatch(support.run, /build:staff|dist-staff/);
  for (const flag of ['VITE_STAFF_SUPPORT_UI_ENABLED', 'VITE_STAFF_SUPPORT_WRITES_UI_ENABLED']) {
    assert.equal(built.env[flag], undefined);
    assert.equal(support.env[flag], 'true');
    assert.equal(full.env[flag], undefined);
  }
  assert.match(publicSite.run, /e2e\/public-live-site-parity\.spec\.ts/);
  assert.match(publicSite.run, /PLAYWRIGHT_EXPECT_PUBLIC_LEAD_ORIGIN=/);
});

test('the required full browser step cannot silently skip the accessibility checks', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/ci-cd.yml', import.meta.url), 'utf8'));
  const step = ci.jobs['release-gate'].steps.find((item) => item.name === 'Run full Playwright suite');
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url)));
  assert.equal(step.env.AXE_SCRIPT_PATH, 'node_modules/axe-core/axe.min.js');
  assert.match(step.run, /^test -s "\$AXE_SCRIPT_PATH"\nnpm run test:e2e .+ --retries=0\n$/);
  assert.equal(manifest.dependencies?.['axe-core'], undefined);
  const version = manifest.devDependencies?.['axe-core'];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.packages[''].devDependencies['axe-core'], version);
  assert.equal(lock.packages['node_modules/axe-core'].version, version);
  assert.equal(lock.packages['node_modules/axe-core'].dev, true);
  assert.match(lock.packages['node_modules/axe-core'].integrity, /^sha512-/);
});
