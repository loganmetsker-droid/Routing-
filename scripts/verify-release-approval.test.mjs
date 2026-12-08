import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { verifyReleaseApproval } from './verify-release-approval.mjs';

const repository = 'trovan/routing';
const runId = '42';
const envPath = 'repos/trovan/routing/environments/production';
const rulesPath = envPath + '/deployment-branch-policies?per_page=100';
const historyPath = 'repos/trovan/routing/actions/runs/42/approvals';
const environment = { id: 22, name: 'Production' };
const approval = {
  state: 'approved', environments: [environment], user: { type: 'User', id: 93, login: 'fixture-private-name' },
  comment: 'fixture-private-review',
};
const policy = { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] };
const configured = {
  ...environment,
  protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { id: 93 } }] }],
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
};

function fixture(overrides = {}, fields = {}) {
  const responses = { [envPath]: configured, [rulesPath]: policy, [historyPath]: [approval], ...overrides };
  const calls = [];
  return { calls, input: {
    repository, runId, attempt: '1', ref: 'refs/heads/main', target: 'production',
    getJson: async path => { calls.push(path); assert.ok(Object.hasOwn(responses, path)); return responses[path]; },
    ...fields,
  } };
}

test('requires the configured native approval for the exact run and target; returns a redacted receipt', async () => {
  const { input, calls } = fixture();
  assert.deepEqual(await verifyReleaseApproval(input), { target: 'production', runId });
  assert.deepEqual(calls, [envPath, rulesPath, historyPath]);
});

test('does not reuse run-wide review history on reruns or accept a tag, other ref, or unknown context', async () => {
  for (const fields of [
    { attempt: '2' }, { ref: 'refs/tags/main' }, { ref: 'refs/heads/develop' },
    { target: 'preview' }, { runId: '.invalid' }, { repository: '../routing' },
  ]) {
    const { input, calls } = fixture({}, fields);
    await assert.rejects(verifyReleaseApproval(input), /fresh promotion workflow dispatch|Invalid release approval context/);
    assert.deepEqual(calls, []);
  }
});

test('rejects absent approval, rejected requests, wrong environment IDs and unconfigured approvers', async () => {
  for (const reviews of [
    [],
    [{ ...approval, environments: [{ ...environment, id: 99 }] }],
    [{ ...approval, environments: [{ id: 22, name: 'staging' }] }],
    [{ ...approval, user: { type: 'User', id: 94 } }],
    [{ ...approval, user: { type: 'Bot', id: 93 } }],
    [approval, { ...approval, state: 'rejected' }],
  ]) {
    const { input } = fixture({ [historyPath]: reviews });
    await assert.rejects(verifyReleaseApproval(input), /no matching approval/);
  }
});

test('blocks an unprotected environment or wildcard, tag or incomplete rules before looking up approvals', async () => {
  for (const [overrides, reason] of [
    [{ [envPath]: { ...configured, protection_rules: [] } }, /required reviewer/],
    [{ [envPath]: { ...configured, deployment_branch_policy: null } }, /exact main branch/],
    [{ [rulesPath]: { total_count: 2, branch_policies: policy.branch_policies } }, /exact main branch policy/],
    [{ [rulesPath]: { total_count: 1, branch_policies: [{ name: 'main', type: 'tag' }] } }, /exact main branch policy/],
    [{ [rulesPath]: { total_count: 1, branch_policies: [{ name: 'release/*' }] } }, /exact main branch policy/],
  ]) {
    const { input, calls } = fixture(overrides);
    await assert.rejects(verifyReleaseApproval(input), reason);
    assert.ok(!calls.includes(historyPath));
  }
});

test('promotion verifies native environment approval on every phase before checkout of the requested SHA or deployment credentials', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.promote.steps;
  const main = steps.findIndex(step => step.name === 'Checkout protected main for provenance');
  const ci = steps.findIndex(step => step.name === 'Require reviewed SHA and successful release CI');
  const approval = steps.findIndex(step => step.name === 'Verify protected environment approval');
  const candidate = steps.findIndex(step => step.name === 'Checkout exact release SHA');
  const firstProviderCredential = steps.findIndex(step => Object.keys(step.env ?? {})
    .some(name => /^(?:CLOUDFLARE_API_TOKEN|RENDER_API_KEY)$/.test(name)));
  assert.equal(workflow.permissions.actions, 'read');
  assert.equal(workflow.jobs.promote.environment, '${{ inputs.target }}');
  assert.ok(main >= 0 && ci > main && approval > ci && candidate > approval && firstProviderCredential > approval);
  assert.equal(steps[approval].if, undefined);
  assert.equal(steps[approval]['continue-on-error'], undefined);
  assert.deepEqual(steps[approval].env, {
    RELEASE_TARGET: '${{ inputs.target }}',
    GITHUB_TOKEN: '${{ github.token }}',
  });
  assert.equal(steps[approval].run, 'node scripts/verify-release-approval.mjs');
});
