import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { makeReleaseFetch } from './protected-staging-fetch.mjs';
import { verifyCustomerSignInConfig } from './verify-customer-sign-in-config.mjs';
import { isBackendReady, readBackendReleaseSha } from './backend-health-contract.mjs';

const shaPattern = /^[0-9a-f]{40}$/;
const servicePattern = /^srv-[0-9a-z]{1,64}$/;
const deployPattern = /^dep-[0-9a-z]{1,64}$/;
const workspacePattern = /^(?:tea|usr)-[0-9a-z]{1,64}$/;
const waiting = new Set(['created', 'queued', 'build_in_progress', 'pre_deploy_in_progress', 'update_in_progress']);
const failed = new Set(['build_failed', 'pre_deploy_failed', 'update_failed', 'canceled', 'deactivated']);

function requireSha(value) {
  if (!shaPattern.test(value || '')) throw new Error('RELEASE_SHA must be an exact lowercase commit SHA');
  return value;
}

async function requestJson(fetchImpl, url, init, acceptedStatuses, label) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, redirect: 'manual' });
    if (!acceptedStatuses.includes(response.status)) {
      throw new Error(`HTTP ${response.status}`);
    }
  } catch {
    await response?.body?.cancel().catch(() => {});
    // Provider errors and redirect targets can contain untrusted text.
    throw new Error(`${label}: ${response ? `HTTP ${response.status}` : 'request failed'}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`${label}: response did not contain a usable JSON record`);
  }
}

function observeDeploy(deploy, id, sha, label) {
  if (deploy?.id !== id) throw new Error(`${label}: provider response does not match the triggered deploy ID`);
  if (deploy.commit?.id && deploy.commit.id !== sha) throw new Error(`${label}: provider reports a different commit`);
  if (failed.has(deploy.status)) throw new Error(`${label}: ${deploy.status}`);
  if (deploy.status === 'live') {
    if (deploy.commit?.id !== sha) throw new Error(`${label}: live deploy has no exact commit confirmation`);
    return true;
  }
  if (!waiting.has(deploy.status)) throw new Error(`${label}: provider returned an unrecognized deploy status`);
  return false;
}

async function verifyStagingRenderService({ read, serviceId, workspace, sha, kind, initialActivation }) {
  const root = `https://api.render.com/v1/services/${serviceId}`;
  const label = `Render staging ${kind}`;
  const service = await read(root, label);
  if (service?.id !== serviceId || service.ownerId !== workspace) {
    throw new Error(`${label}: service does not belong to the pinned staging workspace`);
  }
  if (service.type !== 'private_service' || typeof service.repo !== 'string' || !service.repo.trim()) {
    throw new Error(`${label}: expected a Git-backed private service`);
  }
  const autoOff = service.autoDeployTrigger === undefined
    ? service.autoDeploy === 'no'
    : service.autoDeployTrigger === 'off' && service.autoDeploy !== 'yes';
  if (!autoOff) throw new Error(`${label}: auto-deploy must be off`);
  const details = service.serviceDetails;
  const runtime = details?.runtime ?? details?.env;
  const commands = details?.envSpecificDetails;
  if (!commands || typeof commands !== 'object' || Array.isArray(commands) || !runtime) {
    throw new Error(`${label}: runtime command configuration is missing`);
  }
  if (kind === 'optimizer') {
    if (![undefined, ''].includes(commands.preDeployCommand)) {
      throw new Error(`${label}: unexpected pre-deploy command`);
    }
    return;
  }
  if (runtime !== 'docker' || !['', '.', './'].includes(service.rootDir ?? '') ||
      !['', '.', './'].includes(commands?.dockerContext ?? '') ||
      !['backend/Dockerfile.render', './backend/Dockerfile.render'].includes(commands?.dockerfilePath) ||
      commands.dockerCommand || commands.preDeployCommand !== 'node staging-migration.cjs --apply') {
    throw new Error(`${label}: expected the root Docker build, image start command and exact guarded pre-deploy command`);
  }

  // Query these nonsecret service-level pins only. Do not list the entire
  // environment or retrieve DATABASE_URL, credentials or environment groups.
  for (const [key, allowed] of [
    ['TROVAN_IMAGE_MODE', ['staging']],
    ['TROVAN_STAGE_PHASE', ['serve']],
    ['TROVAN_STAGING_MIGRATION_SCHEMA_MODE', initialActivation ? ['fresh'] : ['fresh', 'upgrade']],
    ['TROVAN_STAGING_MIGRATION_APPROVED_SHA', [sha]],
  ]) {
    const entry = await read(`${root}/env-vars/${key}`, `${label} ${key}`);
    if (entry?.key !== key || !allowed.includes(entry.value)) {
      throw new Error(`${label}: ${key} does not match the approved release configuration`);
    }
  }
}

// The write step only speaks to Render's management API. The separate
// runtime check does not get this key and uses the configured Access profile.
export async function deployRenderRelease(env = process.env, {
  fetchImpl = fetch, wait = sleep, now = () => performance.now(), log = console.log,
  timeoutMs = 18 * 60_000, intervalMs = 10_000,
} = {}) {
  const sha = requireSha(env.RELEASE_SHA);
  if (!['staging', 'production'].includes(env.TROVAN_RELEASE_TARGET)) {
    throw new Error('TROVAN_RELEASE_TARGET must explicitly be staging or production');
  }
  const staging = env.TROVAN_RELEASE_TARGET === 'staging';
  const initialActivation = env.TROVAN_STAGING_INITIAL_ACTIVATION === 'true';
  if (initialActivation && !staging) throw new Error('Initial activation requires the staging release target');
  const workspace = env.RENDER_STAGING_WORKSPACE_ID;
  if (staging && !workspacePattern.test(workspace || '')) {
    throw new Error('RENDER_STAGING_WORKSPACE_ID is required for a staging deploy');
  }
  const services = [['optimizer', env.RENDER_ROUTING_SERVICE_ID], ['backend', env.RENDER_BACKEND_SERVICE_ID]];
  if (services.some(([, id]) => !servicePattern.test(id || '')) || services[0][1] === services[1][1]) {
    throw new Error('Distinct Render optimizer and backend service IDs are required');
  }
  const key = env.RENDER_API_KEY;
  if (!/^[\x21-\x7e]+$/.test(key || '')) throw new Error('A Render API key is required');
  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  const deadline = now() + timeoutMs;
  const remaining = (label) => {
    const ms = Math.floor(deadline - now());
    if (ms < 1) throw new Error(`${label}: deploy wait timed out; inspect the provider before retrying`);
    return ms;
  };
  const read = (url, label) => requestJson(fetchImpl, url, {
    headers, signal: AbortSignal.timeout(Math.min(10_000, remaining(label))),
  }, [200], label);
  const stageCheck = ([kind, serviceId]) => verifyStagingRenderService({ read, kind, serviceId, workspace, sha, initialActivation });
  if (staging) {
    await Promise.all(services.map(stageCheck));
    log('Render staging workspace and exact migration configuration verified');
  }
  const receipt = {};
  for (const [name, serviceId] of services) {
    if (staging && name === 'backend') {
      // Render's DB pre-deploy also checks the pin. Re-read here because the
      // initial management configuration could change while the optimizer rolls.
      await stageCheck([name, serviceId]);
    }
    const url = `https://api.render.com/v1/services/${serviceId}/deploys`;
    // Do not repeat a POST. Even a lost response may have started a deploy.
    const submitted = await requestJson(fetchImpl, url, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitId: sha, clearCache: 'do_not_clear' }),
      signal: AbortSignal.timeout(Math.min(10_000, remaining(name))),
    }, [201, 202], `Render ${name} trigger (inspect provider before retrying)`);
    const id = submitted?.id;
    if (typeof id !== 'string' || !deployPattern.test(id)) {
      throw new Error(`Render ${name} did not return a trackable deployment ID; inspect provider before retrying`);
    }
    const label = `Render ${name} ${id}`;
    if (submitted.commit?.id && submitted.commit.id !== sha) throw new Error(`${label}: provider reports a different commit`);
    log(`${label}: exact commit requested`);
    while (true) {
      const observed = await requestJson(fetchImpl, `${url}/${id}`, {
        headers, signal: AbortSignal.timeout(Math.min(10_000, remaining(label))),
      }, [200], label);
      remaining(label);
      if (observeDeploy(observed, id, sha, label)) break;
      await wait(Math.min(intervalMs, remaining(label)));
    }
    receipt[name] = id;
    log(`${label}: exact commit live`);
  }
  return { ok: true, sha, deployIds: receipt };
}

function serviceOrigin(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must use a credential-free HTTPS origin`); }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`${label} must use a credential-free HTTPS origin`);
  }
  return url.origin;
}

export async function verifyRenderReleaseRuntime(env = process.env, {
  fetchImpl = fetch, wait = sleep, attempts = 12, intervalMs = 5_000,
} = {}) {
  const sha = requireSha(env.RELEASE_SHA);
  const backend = serviceOrigin(env.BACKEND_URL, 'BACKEND_URL');
  const optimizer = serviceOrigin(env.ROUTING_SERVICE_URL, 'ROUTING_SERVICE_URL');
  if (backend === optimizer) throw new Error('Render API and optimizer must use distinct origins');
  const fetchRelease = makeReleaseFetch([backend, optimizer], env, fetchImpl);
  const probes = [
    ['Backend readiness', `${backend}/api/health/readiness`, isBackendReady],
    ['Backend runtime', `${backend}/api/health/runtime`, (value) => readBackendReleaseSha(value) === sha],
    ['Optimizer health', `${optimizer}/health`, (value) => value?.status === 'healthy' && value?.releaseSha === sha],
  ];
  let failure;
  for (let i = 0; i < attempts; i += 1) {
    // Wait for all runtime checks before starting the next attempt.
    const runtimeProbes = probes.map(async ([label, url, verify]) => {
      const value = await requestJson(fetchRelease, url, {
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(10_000),
      }, [200], label);
      if (!verify(value)) throw new Error(`${label}: response did not prove readiness and the expected release where applicable`);
    });
    const observations = await Promise.allSettled([
      ...runtimeProbes,
      verifyCustomerSignInConfig(env, { fetchImpl: fetchRelease }),
    ]);
    failure = observations.find((observation) => observation.status === 'rejected');
    if (!failure) return { ok: true, sha, probes: observations.length };
    if (i + 1 < attempts) await wait(intervalMs);
  }
  throw new Error(`Render runtime did not converge before frontend deployment: ${failure?.reason.message || 'no valid probe'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  const run = mode === '--deploy' ? deployRenderRelease : mode === '--verify-runtime' ? verifyRenderReleaseRuntime : null;
  if (!run) {
    console.error('Expected --deploy or --verify-runtime');
    process.exitCode = 1;
  } else {
    run().then((result) => console.log(JSON.stringify(result))).catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
