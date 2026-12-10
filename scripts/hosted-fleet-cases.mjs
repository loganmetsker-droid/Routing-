import { readHostedWorkosConfig, requireHttpsOrigin } from './hosted-workos-config.mjs';
import { isBackendReady, readBackendReleaseSha } from './backend-health-contract.mjs';
import { validateDriverIdentity } from './staging-smoke-contracts.mjs';

// Same public application aliases as staging-frontend-ingress.mjs. The API
// may be provisioned later; accept only a distinct reviewed staging sibling.
export function requireHostedTargets(env, audience, frontendOrigin, backendOrigin, customerOrigin) {
  const website = 'https://customer-stage.trytrovan.com';
  const staff = 'https://staff-stage.trytrovan.com';
  const allowlist = (env.TROVAN_STAGING_ACCESS_ORIGINS || '').split(',').map(origin =>
    requireHttpsOrigin(origin.trim(), 'protected staging allowlist'));
  if (env.TROVAN_RELEASE_TARGET !== 'staging' ||
      !['staff', 'customer'].includes(audience) ||
      frontendOrigin !== (audience === 'staff' ? staff : website) ||
      (audience === 'staff' && customerOrigin !== website) ||
      !/^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*-stage\.trytrovan\.com$/.test(backendOrigin) ||
      [website, staff, 'https://intake-bridge-stage.trytrovan.com'].includes(backendOrigin) ||
      ![frontendOrigin, backendOrigin, ...(audience === 'staff' ? [customerOrigin] : [])]
        .every(origin => allowlist.includes(origin))) {
    throw new Error('Browser tests require approved protected staging targets');
  }
}

const localOrigin = (value, name) => {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}\/?$/.test(value ?? '')) {
    throw new Error(name + ' must be an explicit loopback origin and port');
  }
  return new URL(value).origin;
};
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export function requireFleetPin(env) {
  if (!uuid.test(env.STAGING_FIXTURE_PRIMARY_ORG_ID ?? '')) throw new Error('Require independently pinned STAGING_FIXTURE_PRIMARY_ORG_ID');
  return env.STAGING_FIXTURE_PRIMARY_ORG_ID;
}
export function readPersistenceCase(env) {
  const local = env.PLAYWRIGHT_LIVE_PERSISTENCE === 'true';
  const hosted = env.TROVAN_REQUIRE_HOSTED_PERSISTENCE === 'true';
  if (!local && !hosted) return null;
  if (local && hosted) throw new Error('Choose exactly one persistence environment');
  if (local) {
    if (env.PLAYWRIGHT_SKIP_WEBSERVER !== 'true' || !env.LAUNCH_AUDIT_EMAIL?.trim() || !env.LAUNCH_AUDIT_PASSWORD?.trim()) {
      throw new Error('Isolated persistence requires explicit LAUNCH_AUDIT_EMAIL, LAUNCH_AUDIT_PASSWORD and PLAYWRIGHT_SKIP_WEBSERVER=true');
    }
    const frontendOrigin = localOrigin(env.PLAYWRIGHT_BASE_URL, 'PLAYWRIGHT_BASE_URL');
    const backendOrigin = localOrigin(env.LAUNCH_AUDIT_API_URL, 'LAUNCH_AUDIT_API_URL');
    if (frontendOrigin === backendOrigin) throw new Error('Isolated persistence requires separate UI and API origins');
    return { mode: 'local', frontendOrigin, backendOrigin, email: env.LAUNCH_AUDIT_EMAIL, password: env.LAUNCH_AUDIT_PASSWORD };
  }
  if (env.TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES !== 'true') {
    throw new Error('Synthetic staging entity writes require TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES=true');
  }
  const expectedOrganizationId = requireFleetPin(env);
  const config = readHostedWorkosConfig(env, 'customer', { required: true });
  requireHostedTargets(env, 'customer', config.frontendOrigin, config.backendOrigin);
  if (!/^[0-9a-f]{40}$/.test(env.RELEASE_SHA ?? '')) throw new Error('Require the full reviewed RELEASE_SHA');
  return { ...config, mode: 'hosted', expectedOrganizationId, releaseSha: env.RELEASE_SHA };
}

export function requirePersistenceActor(payload, organizationId) {
  const user = payload?.data?.user;
  if (!uuid.test(organizationId ?? '') || payload?.error || user?.authProvider !== 'workos' || user.organizationId !== organizationId ||
      !user.id || !user.sessionId || !Array.isArray(user.roles) || !user.roles.some(role => ['ADMIN', 'OWNER'].includes(role))) {
    throw new Error('WorkOS session does not match the approved synthetic fleet administrator');
  }
  return { id: user.id, sessionId: user.sessionId };
}

export function requireFleetDriver(payload, primary) {
  const driver = payload?.data?.user;
  if (payload?.error || !primary || driver?.authProvider !== 'workos' || !driver.sessionId || driver.sessionId === primary.sessionId ||
      validateDriverIdentity(driver, primary).length) throw new Error('Expected a distinct driver-only session in the approved synthetic fleet');
}

// The transport must not follow redirects. Never expose HTML or JSON from a
// credential-bearing request in an exception, trace, screenshot or receipt.
export async function getCaseJson(request, url, headers) {
  try {
    const response = await request.get(url, { headers, maxRedirects: 0, timeout: 12_000 });
    if (response.status() !== 200 || !/^application\/json(?:;|$)/i.test(response.headers()['content-type'] ?? '')) throw new Error();
    const payload = await response.json();
    if (!payload || payload.error) throw new Error();
    return payload;
  } catch { throw new Error('Required API result is unavailable, redirected or not successful JSON'); }
}

export async function checkPersistenceBackend(request, config) {
  const base = config.backendOrigin;
  if (config.mode === 'hosted') {
    if (!isBackendReady(await getCaseJson(request, base + '/api/health/readiness')) ||
        readBackendReleaseSha(await getCaseJson(request, base + '/api/health/runtime')) !== config.releaseSha) {
      throw new Error('Protected staging is not ready on the approved release SHA');
    }
  }
  const auth = (await getCaseJson(request, base + '/api/auth/config'))?.data?.auth;
  const allowed = config.mode === 'hosted'
    ? auth?.preferredProvider === 'workos' && auth.configured === true && auth.localLoginAllowed === false
    : auth?.preferredProvider === 'local-config' && auth.localLoginAllowed === true;
  if (!allowed) throw new Error('Backend authentication mode does not match the requested persistence environment');
}

export function checkWorkspaceResponse(role, status, contentType, payload, boardPairs) {
  const data = payload?.data;
  // ApiResponseInterceptor moves the first returned array (routes) to
  // data.items and supplies its total. Do not mistake unrelated JSON for it.
  const routes = data?.items;
  if (status !== 200 || !/^application\/json(?:;|$)/i.test(contentType ?? '') || payload?.error ||
      data?.ok !== true || !Array.isArray(routes) || !routes.length ||
      data.total !== routes.length) throw new Error('Required seeded workspace data unavailable');
  const validId = value => typeof value === 'string' && value.trim().length > 0;
  const pairs = new Set();
  if (role === 'dispatcher' && Array.isArray(data.routeRunStops) && Array.isArray(data.exceptions) && data.dispatchReadiness) {
    const ids = new Set(routes.map(route => route?.id).filter(validId));
    for (const stop of data.routeRunStops) {
      if (validId(stop?.id) && ids.has(stop.routeId)) pairs.add(JSON.stringify([stop.routeId, stop.id]));
    }
  } else if (role === 'driver' && validId(data.driver?.id)) {
    for (const route of routes) {
      if (!validId(route?.routeRun?.id) || !Array.isArray(route.stops)) continue;
      for (const stop of route.stops) {
        const pair = JSON.stringify([route.routeRun.id, stop?.id]);
        if (validId(stop?.id) && stop.routeId === route.routeRun.id && boardPairs?.has(pair)) pairs.add(pair);
      }
    }
  }
  if (!pairs.size) throw new Error('No matching seeded route and stop in persisted workspace data');
  return pairs;
}

export async function requireApplicationDenial(response, status) {
  try {
    if (![401, 403].includes(status) || response.status() !== status ||
        !/^application\/json(?:;|$)/i.test(response.headers()['content-type'] ?? '')) throw new Error();
    const payload = await response.json();
    if (payload?.data !== null || !payload.meta?.request_id ||
        typeof payload.error?.code !== 'string' || !payload.error.code) throw new Error();
  } catch { throw new Error('Expected a Trovan API denial; an edge rejection or sign-in screen is not application evidence'); }
}

// Both WorkOS SDK clients use the default API host. This only recognizes
// the exact provider logout transaction, not an arbitrary HTTPS redirect.
export function isWorkosLogoutUrl(value, frontendOrigin) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const returnTo = new URL(url.searchParams.get('return_to') || '');
    return url.origin === 'https://api.workos.com' && url.pathname === '/user_management/sessions/logout' &&
      !url.username && !url.password && Boolean(url.searchParams.get('session_id')) &&
      returnTo.origin === frontendOrigin && !returnTo.username && !returnTo.password && ['/', '/login'].includes(returnTo.pathname);
  } catch { return false; }
}
