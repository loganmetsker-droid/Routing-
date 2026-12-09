import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readBackendReleaseSha } from './backend-health-contract.mjs';
import { assertAnonymousAccessDenied, makeReleaseFetch } from './protected-staging-fetch.mjs';
import { stagingFixtureOrganizationConfig, validateTenantIdentities } from './staging-smoke-contracts.mjs';
import { normalizeStagingLeadInbox, stagingLeadInboxProof } from '../workers/site.mjs';

const website = 'https://customer-stage.trytrovan.com';
const staff = 'https://staff-stage.trytrovan.com';
const bridge = 'https://intake-bridge-stage.trytrovan.com';
const leadPath = '/api/marketing-leads';
const backendPattern = /^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*-stage\.trytrovan\.com\/?$/;
const shaPattern = /^[a-f0-9]{40}$/;
const get = (url, transport, headers) => transport(url, {
  method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8_000),
  headers: { 'Cache-Control': 'no-cache', ...headers },
});
const mediaType = response => response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();

function deniedIO() {
  throw new Error('Configuration check must not use the network.');
}

function parseOptions(args) {
  if (!args.length) return { online: false };
  if (args[0] !== '--probe-edge' || new Set(args).size !== args.length ||
    args.slice(1).some(arg => !['--probe-fixtures', '--check-inbox'].includes(arg))) {
    throw new Error('Usage: i03-staging-check.mjs [--probe-edge [--probe-fixtures] [--check-inbox]]');
  }
  return { online: true, fixtures: args.includes('--probe-fixtures'), inbox: args.includes('--check-inbox') };
}

function config(env, flags) {
  if (env.TROVAN_RELEASE_TARGET !== 'staging') throw new Error('Require TROVAN_RELEASE_TARGET=staging');
  const sha = env.RELEASE_SHA;
  if (!shaPattern.test(sha ?? '') || env.I03_APPROVED_RELEASE_SHA !== sha) {
    throw new Error('Require matching RELEASE_SHA and independently approved I03_APPROVED_RELEASE_SHA');
  }
  const backendInput = env.STAGING_BACKEND_URL;
  if (!backendPattern.test(backendInput ?? '') || env.I03_APPROVED_BACKEND_ORIGIN !== new URL(backendInput).origin) {
    throw new Error('Require an exact approved -stage.trytrovan.com backend origin');
  }
  const backend = new URL(backendInput).origin;
  if ([website, staff, bridge].includes(backend)) throw new Error('The backend must be a separate staging origin');
  const targets = [website, staff, backend];
  // Validate the staging Access allowlist/credentials before any request.
  makeReleaseFetch(targets, env, deniedIO);
  if (flags.fixtures && env.I03_ALLOW_FIXTURE_SESSION_TOUCH !== 'true') {
    throw new Error('Fixture authentication updates last-seen timestamps; require I03_ALLOW_FIXTURE_SESSION_TOUCH=true');
  }
  const { organizations, issues } = stagingFixtureOrganizationConfig(env);
  const tokens = [env.STAGING_AUTH_TOKEN, env.STAGING_SECOND_ORG_AUTH_TOKEN, env.STAGING_OPERATOR_AUTH_TOKEN];
  if (flags.fixtures && (issues.length || new Set(tokens).size !== 3 ||
    !tokens.every(value => typeof value === 'string' && /^[A-Za-z0-9._~-]{1,8192}$/.test(value)))) {
    throw new Error('Require three distinct staging organization pins and WorkOS-backed application tokens');
  }
  const inbox = flags.inbox ? normalizeStagingLeadInbox(env.STAGING_LEAD_VERIFIED_INBOX) : null;
  if (flags.inbox && !inbox) throw new Error('Require a verified dedicated staging inbox');
  return { sha, backend, targets, organizations, tokens, inbox };
}

async function bodyText(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response body');
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let length = 0;
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > limit) throw new Error('Response exceeded the bounded size');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function json(response) {
  if (mediaType(response) !== 'application/json') {
    await response.body?.cancel();
    throw new Error('Expected JSON response');
  }
  return JSON.parse(await bodyText(response, 64 * 1024));
}

async function status(response, expected) {
  if (response.status !== expected) {
    await response.body?.cancel();
    throw new Error('Unexpected HTTP status');
  }
  return response;
}

export async function checkI03Staging(args, env = process.env, fetchImpl = fetch) {
  const flags = parseOptions(args);
  const { sha, backend, targets, organizations, tokens, inbox } = config(env, flags);
  const checks = [];
  const evidence = {
    ok: true, mode: flags.online ? 'staging-get-checks' : 'configuration-only', sha, checks,
    impliesSendApproval: false,
    providerBindingsVerified: false,
    fixtureSessionTouchEnabled: flags.fixtures === true,
  };
  const step = async (name, action) => {
    try {
      await action();
      checks.push({ name, status: 'pass' });
      return true;
    } catch {
      // Never log response data, addresses, session IDs, headers, or URLs.
      checks.push({ name, status: 'fail' });
      evidence.ok = false;
      return false;
    }
  };
  if (!flags.online) return evidence;

  const stageFetch = makeReleaseFetch(targets, env, fetchImpl);
  const probeId = randomUUID();
  const receiptUrl = `${backend}${leadPath}/website/${probeId}`;
  for (const [label, url] of [
    ['website', website], ['website-intake', website + leadPath], ['website-health', website + leadPath + '/health'],
    ['staff', staff], ['backend', backend + '/api/health/runtime'],
    ['bridge', bridge + '/internal/website-leads/' + probeId],
  ]) {
    if (!await step(`access:${label}:anonymous-denied`, () => assertAnonymousAccessDenied(url, fetchImpl))) return evidence;
  }
  const checkBackendSha = async () => {
    const payload = await json(await status(await get(backend + '/api/health/runtime', stageFetch), 200));
    if (readBackendReleaseSha(payload) !== sha) throw new Error('Release identity mismatch');
  };
  if (!await step('release:backend-sha', checkBackendSha)) return evidence;
  for (const [label, origin] of [['website', website], ['staff', staff]]) {
    if (!await step(`release:${label}-sha`, async () => {
      const response = await status(await get(origin, stageFetch), 200);
      if (mediaType(response) !== 'text/html') {
        await response.body?.cancel();
        throw new Error('Expected release HTML');
      }
      const html = await bodyText(response, 1024 * 1024);
      const found = [...html.matchAll(/<meta\s+name=["']trovan-release-sha["']\s+content=["']([0-9a-f]{40})["']\s*\/?>/gi)];
      if (found.length !== 1 || found[0][1] !== sha) throw new Error('Release identity mismatch');
    })) return evidence;
  }
  if (!await step('website:intake-read-denied', async () => {
    const response = await status(await get(website + leadPath, stageFetch), 405);
    const payload = await json(response);
    if (response.headers.get('allow') !== 'POST' || payload?.error !== 'Method not allowed.') {
      throw new Error('Unrecognized intake response');
    }
  })) return evidence;

  if (flags.fixtures) {
    const bearer = token => ({ Authorization: `Bearer ${token}` });
    if (!await step('bridge:no-app-session-denied', async () => {
      const response = await status(await get(receiptUrl, stageFetch), 401);
      await response.body?.cancel();
    })) return evidence;
    const actors = ['primary', 'second', 'staff'];
    const users = [];
    for (const [index, actor] of actors.entries()) {
      if (!await step(`fixtures:${actor}-identity`, async () => {
        const payload = await json(await status(await get(backend + '/api/auth/me', stageFetch, bearer(tokens[index])), 200));
        const user = payload?.data?.user;
        if (payload.error != null || !user || user.authProvider !== 'workos' || user.organizationId !== organizations[actor] ||
          ![user.id, user.sessionId].every(value => typeof value === 'string' && value.trim()) ||
          users.some(other => other.id === user.id || other.sessionId === user.sessionId)) {
          throw new Error('Unexpected staging fixture identity');
        }
        users.push(user);
      })) return evidence;
    }
    if (!await step('fixtures:separate-privileged-tenants', () => {
      if (validateTenantIdentities(users[0], users[1]).length) throw new Error('Unrecognized customer fixture roles');
    })) return evidence;
    for (const [index, actor] of actors.slice(0, 2).entries()) {
      if (!await step(`bridge:${actor}-tenant-denied`, async () => {
        const response = await status(await get(receiptUrl, stageFetch, bearer(tokens[index])), 403);
        await response.body?.cancel();
      })) return evidence;
    }
    if (!await step('bridge:staff-correlated-receipt-miss', async () => {
      const response = await status(await get(receiptUrl, stageFetch, bearer(tokens[2])), 404);
      const payload = await json(response);
      if (payload?.error?.message !== 'Website receipt not found.' ||
        response.headers.get('X-Trovan-Website-Receipt-Miss') !== probeId) throw new Error('Unrecognized receipt miss');
    })) return evidence;
  }
  if (flags.inbox && !await step('website:fresh-inbox-proof', async () => {
    const nonce = randomUUID();
    const response = await status(await get(website + leadPath + '/health', stageFetch, {
      'X-Trovan-I03-Probe': nonce,
      'X-Trovan-I03-Inbox-Proof': await stagingLeadInboxProof(inbox, nonce),
    }), 200);
    const payload = await json(response);
    if (payload?.status !== 'ready' || payload.stagingInboxProbe !== nonce) throw new Error('Unrecognized inbox proof');
  })) return evidence;

  await step('release:backend-sha-after-checks', checkBackendSha);
  return evidence;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkI03Staging(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  }).catch(error => {
    // Validation errors use fixed messages only.
    console.error(error.message);
    process.exitCode = 1;
  });
}
