import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const worker = 'trytrovan-lead-bridge-staging';
const host = 'intake-bridge-stage.trytrovan.com';
const database = { id: '5e4e4c7b-5782-429f-bd9e-d3f9fd2b5998', name: 'trovan-leads-staging' };
const modules = ['website-lead-bridge.mjs', 'website-lead-readback.mjs'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{32}$/;
const commit = /^[0-9a-f]{40}$/;
const origin = 'https://api.cloudflare.com/client/v4';
const check = (condition, message) => { if (!condition) throw new Error(message); };

function activeDeployment(result) {
  check(Array.isArray(result?.deployments) && result.deployments.length > 0,
    'No deployed inert rollback baseline');
  const deployments = [...result.deployments];
  check(deployments.every(item => uuid.test(item?.id ?? '') && Number.isFinite(Date.parse(item.created_on))),
    'Unexpected deployment history');
  deployments.sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  check(deployments.length === 1 || Date.parse(deployments[0].created_on) > Date.parse(deployments[1].created_on),
    'Active deployment is ambiguous');
  const latest = deployments[0];
  check(latest.versions?.length === 1 && latest.versions[0]?.percentage === 100 &&
    uuid.test(latest.versions[0]?.version_id ?? ''), 'Active deployment is not a single version');
  return { id: latest.id, version: latest.versions[0].version_id };
}

export async function deployI03InertBridge(env, {
  fetchImpl = fetch,
  readModule = name => readFile(new URL('../workers/' + name, import.meta.url)),
  record,
} = {}) {
  const {
    RELEASE_SHA: sha, I03_APPROVED_RELEASE_SHA: approvedSha,
    I03_CLOUDFLARE_ACCOUNT_ID: account, I03_BRIDGE_ZONE_ID: zone, I03_BRIDGE_ACCESS_APP_ID: app,
    I03_BRIDGE_SERVICE_TOKEN_ID: serviceToken, I03_BRIDGE_BASELINE_VERSION_ID: baseline,
    I03_CLOUDFLARE_READ_TOKEN: readToken, I03_CLOUDFLARE_BRIDGE_DEPLOY_TOKEN: deployToken,
    GITHUB_RUN_ID: runId,
  } = env;
  check(env.TROVAN_RELEASE_TARGET === 'staging' && env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_REF === 'refs/heads/main' && env.GITHUB_RUN_ATTEMPT === '1' &&
    /^[1-9][0-9]*$/.test(runId ?? '') && commit.test(sha ?? '') && sha === approvedSha,
  'Require fresh main staging dispatch and independently approved full SHA');
  check(hex.test(account ?? '') && hex.test(zone ?? '') &&
    [app, serviceToken, baseline].every(id => uuid.test(id ?? '')), 'Missing pinned staging resource identity');
  check([readToken, deployToken].every(token => /^[A-Za-z0-9_-]{20,128}$/.test(token ?? '')) &&
    readToken !== deployToken && typeof record === 'function', 'Require distinct stage-only tokens and evidence output');
  check(!env.POSTMARK_SERVER_TOKEN && !env.LEAD_INTAKE_EMAIL && !env.STAGING_LEAD_VERIFIED_INBOX,
    'Mail inputs are forbidden in this workflow');

  const accountPath = '/accounts/' + account;
  const workerPath = accountPath + '/workers/scripts/' + worker;
  const appPath = accountPath + '/access/apps/' + app;
  async function api(method, path, body) {
    const response = await fetchImpl(origin + path, {
      method, body, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: 'Bearer ' + (method === 'GET' ? readToken : deployToken),
        ...((typeof body === 'string') ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    check(response.ok, 'Cloudflare rejected an I03 ' + method + ' request (HTTP ' + response.status + ')');
    const result = await response.json();
    check(result?.success === true, 'Unsuccessful Cloudflare I03 response');
    const info = result.result_info;
    check(!info || ((info.total_pages === undefined || info.total_pages <= 1) &&
      (!Array.isArray(result.result) || info.total_count === undefined || info.total_count === result.result.length)),
    'Cloudflare returned incomplete I03 inventory');
    return result.result;
  }
  async function checkProtection() {
    const access = await api('GET', appPath);
    check(access?.id === app && access.type === 'self_hosted' && access.domain === host &&
      (access.destinations ?? [{ type: 'public', uri: host }]).length === 1 &&
      (access.destinations ?? [{ type: 'public', uri: host }]).every(
        dest => dest?.type === 'public' && dest.uri === host && !dest.overrides?.length),
    'Bridge Access application must cover only the pinned hostname');
    const policies = await api('GET', appPath + '/policies?per_page=100');
    const policy = Array.isArray(policies) && policies.length === 1 && policies[0];
    const rule = policy?.include?.length === 1 && policy.include[0];
    check(policy?.decision === 'non_identity' && rule && Object.keys(rule).length === 1 &&
      rule.service_token?.token_id === serviceToken && !policy.exclude?.length && !policy.require?.length,
    'Bridge Access must allow only the independently pinned Service Auth token');
    const inventory = await api('GET', accountPath + '/workers/domains?per_page=100');
    check(Array.isArray(inventory), 'Bridge custom hostname inventory was unavailable');
    const domains = inventory.filter(domain => domain?.service === worker || domain?.hostname === host);
    check(domains.length === 1 && domains[0]?.service === worker &&
      domains[0]?.hostname === host && domains[0]?.enabled === true && domains[0]?.previews_enabled === false &&
      domains[0]?.zone_id === zone,
    'Bridge needs an existing, exclusive protected custom hostname');
    const state = await api('GET', workerPath + '/subdomain');
    check(state?.enabled === false && state?.previews_enabled === false, 'Alternate Worker URLs must be off');
    const routes = await api('GET', '/zones/' + zone + '/workers/routes');
    check(Array.isArray(routes) && !routes.some(route => route?.script === worker),
      'Unexpected additional zone route for the bridge');
  }

  const db = await api('GET', accountPath + '/d1/database/' + database.id);
  check(db?.uuid === database.id && db.name === database.name, 'Unexpected staging D1 identity');
  await checkProtection();
  const before = activeDeployment(await api('GET', workerPath + '/deployments'));
  check(before.version === baseline, 'Running version is not the approved inert rollback baseline');

  const contents = await Promise.all(modules.map(readModule));
  const digest = createHash('sha256');
  for (const [i, name] of modules.entries()) {
    const bytes = Buffer.from(contents[i]);
    check(bytes.length > 0, 'Missing Worker module');
    digest.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  const sourceDigest = digest.digest('hex');
  const tag = 'i03-inert-' + sha;
  const evidence = {
    scope: 'staging-inert-bridge-only', worker, host, releaseSha: sha, runId,
    sourceDigest, previousDeploymentId: before.id, previousVersionId: before.version,
    sending: 'not-capable', outcome: 'preflight-passed',
  };
  await record({ ...evidence });

  const metadata = {
    main_module: modules[0],
    compatibility_date: '2026-05-14',
    compatibility_flags: ['nodejs_compat'],
    annotations: { 'workers/tag': tag, 'workers/commit_sha': sha, 'workers/message': 'I03 inert ' + sourceDigest },
    bindings: [
      { type: 'plain_text', name: 'WEBSITE_LEAD_BRIDGE_ENV', text: 'staging' },
      { type: 'plain_text', name: 'WEBSITE_LEAD_BRIDGE_INERT', text: 'true' },
      { type: 'd1', name: 'LEADS_DB', database_id: database.id },
      { type: 'version_metadata', name: 'WORKER_VERSION_METADATA' },
    ],
    keep_bindings: [],
  };
  const form = new FormData();
  form.set('metadata', JSON.stringify(metadata));
  modules.forEach((name, i) => form.set(name,
    new Blob([contents[i]], { type: 'application/javascript+module' }), name));
  const uploaded = await api('POST', workerPath + '/versions', form);
  check(uuid.test(uploaded?.id ?? '') && uploaded.id !== before.version, 'Worker version upload was not confirmed');
  evidence.uploadedVersionId = uploaded.id;
  evidence.outcome = 'uploaded-not-deployed';
  await record({ ...evidence });
  await checkProtection();
  const stillActive = activeDeployment(await api('GET', workerPath + '/deployments'));
  check(stillActive.id === before.id && stillActive.version === before.version,
    'Bridge active deployment changed after preflight');
  evidence.outcome = 'promotion-attempted';
  await record({ ...evidence });
  const deployed = await api('POST', workerPath + '/deployments', JSON.stringify({
    strategy: 'percentage', versions: [{ version_id: uploaded.id, percentage: 100 }],
  }));
  check(uuid.test(deployed?.id ?? '') && deployed.id !== before.id, 'Worker promotion was not confirmed');
  evidence.deploymentId = deployed.id;
  await record({ ...evidence });
  const active = activeDeployment(await api('GET', workerPath + '/deployments'));
  check(active.id === deployed.id && active.version === uploaded.id, 'Active bridge version does not match upload');
  await checkProtection();
  evidence.outcome = 'inert-version-active';
  await record({ ...evidence });
  return evidence;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    check(process.argv.length === 2 && process.env.GITHUB_ACTIONS === 'true',
      'Run only through the protected I03 GitHub workflow');
    const path = process.env.RUNNER_TEMP + '/i03-bridge-evidence.json';
    check(resolve(process.env.RUNNER_TEMP || '.') === process.env.RUNNER_TEMP, 'Invalid runner evidence directory');
    const result = await deployI03InertBridge(process.env, {
      record: evidence => writeFile(path, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 }),
    });
    console.log('I03 verified inert bridge version ' + result.uploadedVersionId);
  } catch {
    // API payloads and stack traces may include sensitive environment details.
    console.error('I03 bridge workflow stopped. Review retained evidence and provider inventory; do not retry blindly.');
    process.exitCode = 1;
  }
}
