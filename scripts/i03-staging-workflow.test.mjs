import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { deployI03InertBridge } from './i03-deploy-inert-bridge.mjs';
import bridge from '../workers/website-lead-bridge.mjs';

const id = (n) => '12345678-1234-4234-8234-' + String(n).padStart(12, '0');
const sha = 'a'.repeat(40);
const account = 'b'.repeat(32);
const zone = 'c'.repeat(32);
const dbId = '5e4e4c7b-5782-429f-bd9e-d3f9fd2b5998';
const workerName = 'trytrovan-lead-bridge-staging';
const host = 'intake-bridge-stage.trytrovan.com';
const accountPath = '/client/v4/accounts/' + account;
const workerPath = accountPath + '/workers/scripts/' + workerName;
const appPath = accountPath + '/access/apps/' + id(1);
const env = {
  RELEASE_SHA: sha, I03_APPROVED_RELEASE_SHA: sha, TROVAN_RELEASE_TARGET: 'staging',
  GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '25',
  I03_CLOUDFLARE_ACCOUNT_ID: account, I03_BRIDGE_ZONE_ID: zone,
  I03_BRIDGE_ACCESS_APP_ID: id(1), I03_BRIDGE_SERVICE_TOKEN_ID: id(2),
  I03_BRIDGE_BASELINE_VERSION_ID: id(3),
  I03_CLOUDFLARE_READ_TOKEN: 'read-fixture-token-only',
  I03_CLOUDFLARE_BRIDGE_DEPLOY_TOKEN: 'write-fixture-token-only',
};
const prior = { id: id(4), created_on: '2026-12-01T00:00:00Z', versions: [{ version_id: id(3), percentage: 100 }] };
const latest = { id: id(6), created_on: '2026-12-02T00:00:00Z', versions: [{ version_id: id(5), percentage: 100 }] };
const evidence = () => { const values = []; return { values, record: async e => values.push(e) }; };

function mockCloudflare(t, override = {}) {
  const writes = [];
  let active = prior;
  let deploymentReads = 0;
  const fetchImpl = async (target, request) => {
    const url = new URL(target);
    assert.equal(url.origin, 'https://api.cloudflare.com');
    assert.equal(request.redirect, 'error');
    const path = url.pathname;
    assert.equal(request.headers.Authorization, 'Bearer ' + (request.method === 'GET'
      ? env.I03_CLOUDFLARE_READ_TOKEN : env.I03_CLOUDFLARE_BRIDGE_DEPLOY_TOKEN));
    let result;
    if (request.method === 'GET') {
      const allowed = {
        [accountPath + '/d1/database/' + dbId]: { uuid: dbId, name: 'trovan-leads-staging' },
        [appPath]: { id: id(1), type: 'self_hosted', domain: host, destinations: [{ type: 'public', uri: host }] },
        [appPath + '/policies']: [{ decision: 'non_identity', include: [{ service_token: { token_id: id(2) } }] }],
        [accountPath + '/workers/domains']: [{ hostname: 'trytrovan.com', service: 'trytrovan' },
          { hostname: host, service: workerName, zone_id: zone, enabled: true, previews_enabled: false }],
        [workerPath + '/subdomain']: { enabled: false, previews_enabled: false },
        ['/client/v4/zones/' + zone + '/workers/routes']: [],
      };
      if (path === workerPath + '/deployments') {
        deploymentReads++;
        const shown = override.raced && deploymentReads === 2 ? { ...latest, id: id(9) } : active;
        result = { deployments: shown === prior ? [prior] : [prior, shown] };
      } else {
        assert.ok(path in allowed, 'unexpected GET endpoint');
        result = override[path] ?? allowed[path];
      }
    } else {
      assert.equal(request.method, 'POST');
      writes.push(path);
      if (path === workerPath + '/versions') {
        const body = request.body;
        const meta = JSON.parse(body.get('metadata'));
        assert.deepEqual([...body.keys()], ['metadata', 'website-lead-bridge.mjs', 'website-lead-readback.mjs']);
        for (const name of [...body.keys()].slice(1)) {
          assert.equal(body.get(name).type, 'application/javascript+module');
          assert.equal(await body.get(name).text(), await readFile(new URL('../workers/' + name, import.meta.url), 'utf8'));
        }
        assert.equal(meta.main_module, 'website-lead-bridge.mjs');
        assert.deepEqual(meta.keep_bindings, []);
        assert.deepEqual(meta.bindings, [
          { type: 'plain_text', name: 'WEBSITE_LEAD_BRIDGE_ENV', text: 'staging' },
          { type: 'plain_text', name: 'WEBSITE_LEAD_BRIDGE_INERT', text: 'true' },
          { type: 'd1', name: 'LEADS_DB', database_id: dbId },
          { type: 'version_metadata', name: 'WORKER_VERSION_METADATA' },
        ]);
        assert.equal(meta.annotations['workers/tag'], 'i03-inert-' + sha);
        assert.equal(meta.annotations['workers/commit_sha'], sha);
        assert.match(meta.annotations['workers/message'], /^I03 inert [a-f0-9]{64}$/);
        result = { id: id(5) };
      } else {
        assert.equal(path, workerPath + '/deployments');
        assert.deepEqual(JSON.parse(request.body), { strategy: 'percentage',
          versions: [{ version_id: id(5), percentage: 100 }] });
        if (!override.drift) active = latest;
        result = latest;
      }
    }
    return Response.json({ success: true, result });
  };
  return { writes, fetchImpl };
}

test('dedicated workflow is manual, stage-pinned and splits GET verification from bridge-only writes', async () => {
  const yaml = await readFile(new URL('../.github/workflows/i03-staging.yml', import.meta.url), 'utf8');
  assert.match(yaml, /^on:\n  workflow_dispatch:/m);
  assert.match(yaml, /environment: staging\b/);
  assert.match(yaml, /group: trovan-release-staging\b/);
  assert.match(yaml, /verify-release-sha-provenance.mjs \|\| exit 1\n\s+node scripts\/verify-release-approval.mjs/);
  assert.match(yaml, /git rev-parse HEAD[^\n]+\|\| exit 1/);
  assert.doesNotMatch(yaml, /POSTMARK|INBOX|--probe-fixtures|--check-inbox|staging:smoke|migration|wrangler|environment: production|\bpull_request\b|^  push:/mi);
  const deploy = yaml.slice(yaml.indexOf('- name: Deploy only'), yaml.indexOf('- name: Retain sanitized'));
  const verify = yaml.slice(yaml.indexOf('- name: Verify staging edges'));
  assert.match(deploy, /if: inputs.operation == 'deploy-inert-bridge'/);
  assert.match(deploy, /^\s+run: node scripts\/i03-deploy-inert-bridge\.mjs$/m);
  assert.doesNotMatch(deploy, /STAGING_ACCESS_CLIENT|STAGING_AUTH_TOKEN/);
  assert.match(verify, /if: inputs.operation == 'verify-edge'/);
  assert.match(verify, /^\s+run: node scripts\/i03-staging-check\.mjs --probe-edge$/m);
  assert.doesNotMatch(verify, /DEPLOY_TOKEN|CLOUDFLARE_READ_TOKEN/);
  const manifest = await readFile(new URL('../wrangler.website-lead-bridge.staging.toml', import.meta.url), 'utf8');
  assert.ok(manifest.includes('name = "' + workerName + '"') && manifest.includes('database_id = "' + dbId + '"'));
  assert.ok(manifest.includes('pattern = "' + host + '"') && manifest.includes('workers_dev = false') && manifest.includes('preview_urls = false'));
});

test('the actual workflow shell gate rejects unapproved operation, attempt and SHA', async () => {
  const yml = await readFile(new URL('../.github/workflows/i03-staging.yml', import.meta.url), 'utf8');
  const script = yml.match(/        run: \|\n((?:          [^\n]+\n)+)/)?.[1];
  assert.ok(script);
  const approved = { PATH: process.env.PATH, GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ATTEMPT: '1',
    RELEASE_SHA: sha, I03_APPROVED_RELEASE_SHA: sha,
    OPERATION: 'verify-edge', APPROVED_OPERATION: 'verify-edge' };
  const invoke = override => spawnSync('bash', ['-c', script], { env: { ...approved, ...override } }).status;
  assert.equal(invoke({}), 0);
  for (const change of [{ GITHUB_REF: 'refs/heads/dev' }, { GITHUB_RUN_ATTEMPT: '2' },
    { RELEASE_SHA: 'a'.repeat(7) }, { I03_APPROVED_RELEASE_SHA: 'b'.repeat(40) },
    { OPERATION: 'deploy-inert-bridge' }, { OPERATION: 'send', APPROVED_OPERATION: 'send' }]) {
    assert.notEqual(invoke(change), 0);
  }
});

test('deploys only the inert bridge version after the pinned protected baseline; records sanitized evidence', async (t) => {
  const state = mockCloudflare(t);
  const log = evidence();
  const result = await deployI03InertBridge(env, { ...state, record: log.record });
  assert.deepEqual(state.writes, [workerPath + '/versions', workerPath + '/deployments']);
  assert.equal(result.uploadedVersionId, id(5));
  assert.equal(result.previousVersionId, id(3));
  assert.equal(result.deploymentId, id(6));
  assert.equal(result.outcome, 'inert-version-active');
  assert.equal(log.values[0].outcome, 'preflight-passed');
  assert.doesNotMatch(JSON.stringify(log.values), /fixture-token|Authorization|POSTMARK|@/);
});

test('wrong approved SHA, target, attempt or a mail secret stops before any network', async () => {
  for (const change of [{ I03_APPROVED_RELEASE_SHA: 'b'.repeat(40) }, { TROVAN_RELEASE_TARGET: 'production' },
    { GITHUB_REF: 'refs/heads/experimental' }, { GITHUB_RUN_ATTEMPT: '2' }, { POSTMARK_SERVER_TOKEN: 'fixture' }]) {
    await assert.rejects(deployI03InertBridge({ ...env, ...change }, {
      fetchImpl: () => assert.fail('must not reach a provider'), record: async () => {},
    }), /Require fresh|Mail inputs/);
  }
});

test('wrong database, permissive Access, alternate route or active previews never uploads', async (t) => {
  for (const [path, result] of [
    [accountPath + '/d1/database/' + dbId, { uuid: id(9), name: 'trovan-leads' }],
    [appPath + '/policies', [{ decision: 'non_identity', include: [{ any_valid_service_token: {} }] }]],
    [accountPath + '/workers/domains', [{ hostname: host, service: workerName, zone_id: zone,
      enabled: true, previews_enabled: true }]],
    [workerPath + '/subdomain', { enabled: false, previews_enabled: true }],
    ['/client/v4/zones/' + zone + '/workers/routes', [{ script: workerName }]],
  ]) {
    const state = mockCloudflare(t, { [path]: result });
    await assert.rejects(deployI03InertBridge(env, { ...state, record: async () => {} }),
      /Unexpected staging D1|only the independently pinned|Alternate Worker|additional zone|exclusive protected/);
    assert.deepEqual(state.writes, []);
  }
});

test('unapproved baseline stops before upload, and a concurrent move stops before promotion', async (t) => {
  const unapproved = mockCloudflare(t);
  await assert.rejects(deployI03InertBridge({ ...env, I03_BRIDGE_BASELINE_VERSION_ID: id(9) },
    { ...unapproved, record: async () => {} }), /approved inert rollback baseline/);
  assert.deepEqual(unapproved.writes, []);
  const raced = mockCloudflare(t, { raced: true });
  const log = evidence();
  await assert.rejects(deployI03InertBridge(env, { ...raced, record: log.record }), /changed after preflight/);
  assert.deepEqual(raced.writes, [workerPath + '/versions']);
  assert.equal(log.values.at(-1).outcome, 'uploaded-not-deployed');
});

test('conflicting active version leaves evidence and never retries or rolls back', async (t) => {
  const state = mockCloudflare(t, { drift: true });
  const log = evidence();
  await assert.rejects(deployI03InertBridge(env, { ...state, record: log.record }), /does not match upload/);
  assert.deepEqual(state.writes, [workerPath + '/versions', workerPath + '/deployments']);
  assert.equal(log.values.at(-1).deploymentId, id(6));
  assert.equal(log.values.at(-1).outcome, 'promotion-attempted');
});

test('an inert bridge with a valid caller cannot read, close or send', async (t) => {
  const secret = 'a'.repeat(64);
  const noMail = t.mock.method(globalThis, 'fetch', () => assert.fail('no outbound call'));
  const db = new Proxy({}, { get: () => assert.fail('inert version must not touch D1') });
  for (const method of ['GET', 'PATCH', 'POST']) {
    const res = await bridge.fetch(new Request('https://' + host + '/internal/website-leads/' + id(9), {
      method, headers: { 'X-Trovan-Bridge-Token': secret, 'X-Trovan-Bridge-Env': 'staging' },
    }), { WEBSITE_LEAD_BRIDGE_SECRET: secret, WEBSITE_LEAD_BRIDGE_ENV: 'staging',
      WEBSITE_LEAD_BRIDGE_INERT: 'true', LEADS_DB: db });
    assert.equal(res.status, 503);
  }
  assert.equal(noMail.mock.callCount(), 0);
});
