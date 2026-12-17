import { pathToFileURL } from 'node:url';
import { assertAnonymousAccessDenied, makeReleaseFetch } from './protected-staging-fetch.mjs';
import { isBackendReady } from './backend-health-contract.mjs';

async function expectBackendReady(response) {
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const invalid = new Error('Backend response did not prove it was ready');
  if (mediaType !== 'application/json' || !response.body) throw invalid;
  let size = 0;
  let body = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 64 * 1024) throw invalid;
    body += decoder.decode(chunk, { stream: true });
  }
  let payload;
  try { payload = JSON.parse(body + decoder.decode()); } catch { throw invalid; }
  if (!isBackendReady(payload)) throw invalid;
}

async function expectSitemap(response) {
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!['application/xml', 'text/xml'].includes(mediaType)) throw new Error('Expected sitemap XML content type');
  if (!response.body) throw new Error('Missing sitemap body');
  let contents = '';
  let size = 0;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 64 * 1024) throw new Error('Sitemap exceeds the verification size limit');
    contents += decoder.decode(chunk, { stream: true });
  }
  contents += decoder.decode();
  if (!/^\s*(?:<\?xml[^>]*\?>\s*)?<urlset(?:\s|>)/.test(contents)) {
    throw new Error('Expected a sitemap urlset document');
  }
}

function expectLocationPolicy(response, expected) {
  const entries = (response.headers.get('permissions-policy') || '').split(',')
    .map(item => item.trim()).filter(item => /^geolocation\s*=/i.test(item));
  if (entries.length !== 1 || entries[0] !== 'geolocation=' + expected ||
      !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') || '')) {
    throw new Error('Unexpected document geolocation policy or content type');
  }
}

function expectStaffFramingDenied(response) {
  const options = response.headers.get('x-frame-options')?.trim().toLowerCase();
  const policy = response.headers.get('content-security-policy') || '';
  if (options !== 'deny' ||
      !policy.split(';').some((directive) => /^\s*frame-ancestors\s+'none'\s*$/i.test(directive))) {
    throw new Error('Staff origin is missing fail-closed anti-framing headers');
  }
  expectLocationPolicy(response, '()');
}

export async function verifyReleaseHealth(env = process.env, { fetchImpl = fetch, attempts = 25, delayMs = 5_000 } = {}) {
  const origins = ['BACKEND_URL', 'ROUTING_SERVICE_URL', 'FRONTEND_URL', 'STAFF_FRONTEND_URL'].map((name) => {
    const value = String(env[name] || '').trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  });
  const releaseFetch = makeReleaseFetch(origins, env, fetchImpl);
  const [backend, routing, customer, staff] = origins;
  const surfaces = [
    { name: 'Backend readiness', url: new URL('/api/health/readiness', backend), check: expectBackendReady },
    { name: 'Routing health', url: new URL('/health', routing) },
    { name: 'Customer entry point', url: new URL('/', customer), check: r => expectLocationPolicy(r, '()') },
    { name: 'Driver run document', url: new URL('/driver/route-runs/policy-probe', customer), check: r => expectLocationPolicy(r, '(self)') },
    { name: 'Tracking document', url: new URL('/track/policy-probe', customer), check: r => expectLocationPolicy(r, '()') },
    { name: 'Staff entry point', url: new URL('/', staff), check: expectStaffFramingDenied },
  ];
  const probes = [...surfaces, { name: 'Public sitemap', url: new URL('/sitemap.xml', customer), check: expectSitemap }];
  async function verifyOne({ url, name, check }) {
    let reason;
    for (let i = 0; i < attempts; i += 1) {
      let response;
      try {
        response = await releaseFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000),
          headers: [customer, staff].some(origin => new URL(origin).origin === url.origin) && url.pathname !== '/sitemap.xml'
            ? { Accept: 'text/html' } : {} });
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
        await check?.(response);
        return;
      } catch (error) {
        reason = error.message;
      } finally {
        if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
      }
      if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    throw new Error(`${name} failed release verification: ${reason}`);
  }
  await Promise.all(probes.map(verifyOne));
  const staging = env.TROVAN_RELEASE_TARGET === 'staging';
  if (staging) {
    await Promise.all(surfaces.map(async ({ url, name }) => {
      try {
        await assertAnonymousAccessDenied(url, fetchImpl);
      } catch {
        throw new Error(`${name} did not prove anonymous access denial`);
      }
    }));
  }
  return { ok: true, checked: probes.length, anonymousDenials: staging ? surfaces.length : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyReleaseHealth().then((result) => console.log(JSON.stringify(result))).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
