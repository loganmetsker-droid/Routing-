import { pathToFileURL } from 'node:url';
import { requireHttpsOrigin } from './hosted-workos-config.mjs';

const responseLimit = 16 * 1024;

async function readAuthConfig(response) {
  let failure;
  if (response.status !== 200) failure = `HTTP ${response.status}`;
  else if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    failure = 'expected a JSON response';
  } else if (!response.body) failure = 'expected a response body';
  if (failure) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Customer auth config: ${failure}`);
  }
  try {
    const decoder = new TextDecoder();
    let bytes = 0;
    let contents = '';
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > responseLimit) throw new Error();
      contents += decoder.decode(chunk, { stream: true });
    }
    const payload = JSON.parse(contents + decoder.decode());
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.error != null) throw new Error();
    // The frontend accepts both the API's envelope and a raw configuration record.
    return Object.hasOwn(payload, 'data') ? payload.data?.auth : payload.auth;
  } catch {
    throw new Error('Customer auth config: invalid, oversized or unreadable configuration');
  }
}

export async function verifyCustomerSignInConfig(env = process.env, { fetchImpl = fetch } = {}) {
  const backend = requireHttpsOrigin(env.BACKEND_URL, 'BACKEND_URL');
  const frontend = requireHttpsOrigin(env.FRONTEND_URL, 'FRONTEND_URL');
  if (backend === frontend) throw new Error('Customer frontend and backend must use distinct origins');
  const url = new URL('/api/auth/config', backend);
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error('Customer auth config: request failed');
  }
  const auth = await readAuthConfig(response);
  if (auth?.preferredProvider !== 'workos' || auth.enabled !== true || auth.configured !== true ||
      auth.workos?.apiKeyConfigured !== true || auth.workos?.clientIdConfigured !== true) {
    throw new Error('Customer auth config: WorkOS must be configured and enabled');
  }
  if (auth.localLoginAllowed !== false) throw new Error('Customer auth config: local password sign-in must be disabled');
  if (auth.workos.redirectUri !== new URL('/auth/callback', frontend).href) {
    throw new Error('Customer auth config: callback does not match the reviewed customer origin');
  }
  return { ok: true, customerWorkosConfig: 'configured' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyCustomerSignInConfig().then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
