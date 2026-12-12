import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readBackendReleaseSha } from './backend-health-contract.mjs';
import { requireHttpsOrigin } from './hosted-workos-config.mjs';
import { assertAnonymousAccessDenied, makeReleaseFetch } from './protected-staging-fetch.mjs';
import { requireApiList, requireStaffOrganizationPage, stagingFixtureOrganizationConfig } from './staging-smoke-contracts.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const root = '/api/staff/support-sessions';
const ttl = 15 * 60_000;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const noStore = (headers) => headers.get('cache-control')?.split(',').some(part => part.trim().toLowerCase() === 'no-store');
const requireFact = (value) => { if (!value) throw new Error('Evidence did not match'); };
const date = (value) => typeof value === 'string' && value.endsWith('Z') ? Date.parse(value) : NaN;

async function readJson(response) {
  requireFact(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json');
  requireFact(response.body);
  let bytes = 0;
  let body = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    requireFact(bytes <= 128 * 1024);
    body += decoder.decode(chunk, { stream: true });
  }
  const payload = JSON.parse(body + decoder.decode());
  requireFact(isRecord(payload) && payload.error == null);
  return payload;
}

function envelope(payload) {
  requireFact(isRecord(payload.data));
  return payload.data;
}

function inputs(env) {
  const sha = env.RELEASE_SHA;
  if (env.TROVAN_RELEASE_TARGET !== 'staging' || env.CI ||
      !shaPattern.test(sha || '') || env.TROVAN_STAGING_SUPPORT_READ_APPROVED_SHA !== sha) {
    throw new Error('Manual staging support requires an explicitly approved release SHA and is not runnable in CI.');
  }
  const { organizations, issues } = stagingFixtureOrganizationConfig(env);
  const staffUserId = env.STAGING_FIXTURE_STAFF_USER_ID;
  const staffToken = env.STAGING_OPERATOR_AUTH_TOKEN;
  const customerToken = env.STAGING_AUTH_TOKEN;
  if (issues.length || !uuid.test(staffUserId || '') || !staffToken || !customerToken ||
      staffToken === customerToken || ![staffToken, customerToken].every(token => /^\S{1,8192}$/.test(token))) {
    throw new Error('Manual staging support requires pinned, distinct fixture identities and application sessions.');
  }
  return { sha, organizations, staffUserId, staffToken, customerToken,
    backend: requireHttpsOrigin(env.STAGING_BACKEND_URL, 'STAGING_BACKEND_URL') };
}

export async function runStagingStaffSupportRead(env = process.env, fetchImpl = fetch) {
  const { sha, organizations, staffUserId, staffToken, customerToken, backend } = inputs(env);
  const request = makeReleaseFetch([backend], env, fetchImpl);
  const exerciseId = randomUUID();
  const reason = 'Synthetic staging support verification ' + exerciseId;
  const checkUrl = backend + '/api/health/runtime';
  let gate = 'protected stage and approved SHA';
  let attemptedStart = false;
  let attemptedEnd = false;
  let sessionId;
  let revoked = false;

  const send = (path, { token, capability, method = 'GET', body } = {}) => request(backend + path, {
    method, signal: AbortSignal.timeout(10_000), redirect: 'manual', cache: 'no-store',
    headers: {
      Accept: 'application/json', 'Cache-Control': 'no-cache',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(capability ? { 'x-trovan-support-capability': capability } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = async (path, opts = {}, status = 200, requireNoStore = false) => {
    const response = await send(path, opts);
    try {
      requireFact(response.status === status && (!requireNoStore || noStore(response.headers)));
      return await readJson(response);
    } finally {
      if (response.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
    }
  };
  const staff = { token: staffToken };
  const matchesSession = (value) => isRecord(value) && value.staffUserId === staffUserId &&
    value.targetOrganizationId === organizations.primary && value.reason === reason &&
    value.ticketReference === exerciseId && value.workspaceAccessEnabled === false;
  const closeSession = async () => {
    attemptedEnd = true;
    await json(root + '/' + sessionId, { ...staff, method: 'DELETE' }, 200, true);
  };
  const confirmRevoked = async () => {
    const result = envelope(await json(root + '/' + sessionId, staff, 200, true));
    requireFact(matchesSession(result) && result.id === sessionId && Number.isFinite(date(result.revokedAt)) &&
      result.revokedByUserId === staffUserId && !Object.hasOwn(result, 'capabilityToken'));
    revoked = true;
  };
  const requireSha = async () => requireFact(readBackendReleaseSha(await json('/api/health/runtime')) === sha);
  try {
    await assertAnonymousAccessDenied(checkUrl, fetchImpl);
    await requireSha();

    gate = 'pinned WorkOS sessions';
    const customer = envelope(await json('/api/auth/me', { token: customerToken })).user;
    const operator = envelope(await json('/api/auth/me', staff)).user;
    requireFact(customer?.authProvider === 'workos' && customer.organizationId === organizations.primary &&
      typeof customer.id === 'string' && customer.id && customer.id !== staffUserId &&
      typeof customer.sessionId === 'string' && customer.sessionId &&
      Array.isArray(customer.roles) && customer.roles.some(role => ['OWNER', 'ADMIN'].includes(role)));
    requireFact(operator?.authProvider === 'workos' && operator.organizationId === organizations.staff &&
      operator.id === staffUserId && typeof operator.sessionId === 'string' && operator.sessionId &&
      operator.sessionId !== customer.sessionId);
    const organizationsResponse = await send('/api/staff/organizations', staff);
    try {
      requireFact(organizationsResponse.status === 200);
      requireStaffOrganizationPage(await readJson(organizationsResponse), organizationsResponse.headers.get('cache-control'));
    } finally {
      if (organizationsResponse.body && !organizationsResponse.bodyUsed) await organizationsResponse.body.cancel().catch(() => {});
    }

    gate = 'scoped support session start and expiry';
    attemptedStart = true;
    const session = envelope(await json(root, { ...staff, method: 'POST',
      body: { organizationId: organizations.primary, reason, ticketReference: exerciseId } }, 201, true));
    // Never close a session from an ambiguous or mismatched creation response.
    requireFact(matchesSession(session) && typeof session.id === 'string' && uuid.test(session.id));
    sessionId = session.id;
    const createdAt = date(session.createdAt);
    const expiresAt = date(session.expiresAt);
    requireFact(session.revokedAt === null && expiresAt - createdAt === ttl && Math.abs(createdAt - Date.now()) < 90_000 &&
      typeof session.capabilityToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(session.capabilityToken));
    const scope = root + '/' + sessionId + '/organizations/' + organizations.primary;
    const access = { ...staff, capability: session.capabilityToken };
    const checkScope = (payload) => payload.supportSession?.id === sessionId &&
      payload.supportSession.expiresAt === session.expiresAt;

    gate = 'scoped profile';
    const profile = envelope(await json(scope + '/profile', access, 200, true));
    requireFact(checkScope(profile) && profile.organization?.id === organizations.primary &&
      typeof profile.organization.name === 'string' && profile.organization.name.trim());

    gate = 'scoped audit readback';
    const audit = await json(scope + '/activity', access, 200, true);
    const page = envelope(audit);
    const rows = requireApiList(audit, 'activity');
    requireFact(checkScope(page) && !Object.hasOwn(page, 'activity') && page.limit === 50 &&
      page.total === rows.length && rows.length <= page.limit);
    for (const action of ['support_session.start', 'support_session.read_organization_profile']) {
      // Postgres audit created_at can use the transaction start timestamp;
      // the creation endpoint separately records clock_timestamp().
      const earliest = action === 'support_session.start' ? createdAt - 90_000 : createdAt;
      requireFact(rows.some(row => row.action === action && row.actorId === staffUserId &&
        row.entityType === 'staff_support_session' && row.entityId === sessionId &&
        date(row.createdAt) >= earliest && date(row.createdAt) < expiresAt));
    }

    gate = 'explicit exit and revocation readback';
    await closeSession();
    await confirmRevoked();
    // Check the availability of this same session, not another tenant or resource.
    gate = 'closed session availability';
    const denied = await send(root + '/' + sessionId + '?availabilityFor=' + organizations.primary, access);
    await denied.body?.cancel();
    requireFact(denied.status === 403);

    gate = 'final approved SHA';
    await requireSha();
    return { ok: true, sha, exerciseId, checks: ['targetBoundSupportSession',
      'scopedProfileAndAuditReadback', 'explicitExitAndRevocationReadback'], scope: 'staging-support-api-read-only' };
  } catch {
    if (sessionId && !revoked) {
      if (!attemptedEnd) {
        try { await closeSession(); } catch { /* Confirm independently. */ }
      }
      try { await confirmRevoked(); } catch { /* No claim of cleanup. */ }
    }
    const cleanup = !attemptedStart ? '' : revoked ? '; this session was closed' :
      '; close was not confirmed; inspect only this exercise before retrying';
    throw new Error('Staff staging support failed at ' + gate + cleanup + ' (exercise ' + exerciseId + ')');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== '--execute') {
    console.error('Manual staging support check requires --execute after explicit exercise approval.');
    process.exitCode = 1;
  } else {
    runStagingStaffSupportRead().then(result => console.log(JSON.stringify(result))).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
