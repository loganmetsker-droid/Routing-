const clientIdHeader = 'CF-Access-Client-Id';
const clientSecretHeader = 'CF-Access-Client-Secret';
const configKeys = [
  'TROVAN_STAGING_ACCESS_ORIGINS',
  'TROVAN_STAGING_ACCESS_CLIENT_ID',
  'TROVAN_STAGING_ACCESS_CLIENT_SECRET',
];

function requestUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Release request URL is invalid');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('Release request URL is unsafe or contains credentials');
  }
  return url;
}

function httpsOrigin(value) {
  const url = requestUrl(value);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || !url.hostname.includes('.')) {
    throw new Error('Protected staging requires credential-free HTTPS origins without paths or queries');
  }
  return url.origin;
}

function releaseAccess(targetUrls, env) {
  const stage = env.TROVAN_RELEASE_TARGET === 'staging';
  const [originList, id, secret] = configKeys.map((key) => String(env[key] || '').trim());
  const targets = new Set();
  if (!stage && (originList || id || secret)) {
    throw new Error('Cloudflare Access credentials are only accepted for the explicit staging release target');
  }
  if (stage) {
    if (!originList || !id || !secret) throw new Error('Protected staging Access origins, client ID and client secret are required');
    if (![id, secret].every((value) => /^[\x21-\x7e]+$/.test(value))) {
      throw new Error('Protected staging Access credentials are malformed');
    }
    const pinned = originList.split(',').map((item) => httpsOrigin(item.trim()));
    const expected = new Set(pinned);
    if (pinned.length !== expected.size || !targetUrls.length) throw new Error('Invalid protected staging origin bindings');
    for (const value of targetUrls) {
      const origin = httpsOrigin(value);
      if (!expected.has(origin)) throw new Error('A release origin is not in the protected staging Access allowlist');
      if (targets.has(origin)) throw new Error('Protected staging services must have distinct release origins');
      targets.add(origin);
    }
  }
  return { targets, id, secret };
}

export function makeReleaseFetch(targetUrls, env = process.env, fetchImpl = fetch) {
  const { targets, id, secret } = releaseAccess(targetUrls, env);
  return async (value, init = {}) => {
    const url = requestUrl(value);
    const headers = new Headers(init.headers);
    // Build, rather than trust, edge headers supplied by probe callers.
    headers.delete(clientIdHeader);
    headers.delete(clientSecretHeader);
    if (!targets.has(url.origin)) return fetchImpl(url, { ...init, headers });
    headers.set(clientIdHeader, id);
    headers.set(clientSecretHeader, secret);
    // Custom headers can survive cross-origin Fetch redirects. Never follow one.
    try {
      return await fetchImpl(url, { ...init, headers, redirect: 'manual' });
    } catch {
      throw new Error('Protected staging request failed');
    }
  };
}

// Node-only WebSocket upgrades reuse the same allowlist and credential
// rules as HTTPS smoke requests. A namespace is not part of the origin.
export function releaseWebSocketBinding(backendUrl, env = process.env) {
  const origin = env.TROVAN_RELEASE_TARGET === 'staging'
    ? httpsOrigin(backendUrl)
    : requestUrl(backendUrl).origin;
  const { targets, id, secret } = releaseAccess([origin], env);
  return { origin, headers: targets.has(origin) ? { [clientIdHeader]: id, [clientSecretHeader]: secret } : undefined };
}

export async function assertAnonymousAccessDenied(value, fetchImpl = fetch) {
  const url = requestUrl(value);
  if (url.protocol !== 'https:') throw new Error('Protected staging anonymous probe requires HTTPS');
  const response = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  await response.body?.cancel();
  if ([401, 403].includes(response.status)) return;
  if ([302, 303].includes(response.status)) {
    try {
      const location = new URL(response.headers.get('location'));
      if (location.protocol === 'https:' && !location.username && !location.password &&
          location.hostname.endsWith('.cloudflareaccess.com') &&
          /^\/cdn-cgi\/access\/login(?:\/|$)/.test(location.pathname)) return;
    } catch { /* An unrelated or malformed redirect does not prove denial. */ }
  }
  throw new Error('Anonymous request was not denied by the protected staging entry point');
}
