import { pathToFileURL } from 'node:url';
import { validateRoutingReadiness } from './staging-smoke-contracts.mjs';
import { isBackendReady } from './backend-health-contract.mjs';

const prometheusTypeLine = /(?:^|\n)# TYPE [a-zA-Z_:][a-zA-Z0-9_:]* (?:counter|gauge|histogram|summary|untyped)\r?\n/;

function httpsOrigin(value, name) {
  const error = () => new Error(`${name} must be a credential-free HTTPS origin`);
  let url;
  try { url = new URL(value); } catch { throw error(); }
  if (url.protocol !== 'https:' || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash) throw error();
  return url.origin;
}

async function readBody(response, limit, { prefix = false } = {}) {
  if (!response.body) throw new Error('Missing body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = limit;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      if (value.byteLength > remaining) {
        if (!prefix) throw new Error('Response exceeds probe limit');
        return text + decoder.decode(value.subarray(0, remaining));
      }
      text += decoder.decode(value, { stream: true });
      remaining -= value.byteLength;
      if (prefix && prometheusTypeLine.test(text)) return text;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function probe(fetchImpl, { name, origin, path, header, mime, statuses = [200], check, prefix }) {
  let response;
  try {
    response = await fetchImpl(new URL(path, origin), {
      method: 'GET',
      headers: { Accept: mime || '*/*', 'Cache-Control': 'no-cache', ...header },
      credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(20_000),
    });
    if (!statuses.includes(response.status)) return { name, ok: false, reason: `unexpected HTTP ${response.status}` };
    if (mime && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== mime) {
      return { name, ok: false, reason: 'unexpected content type' };
    }
    if (check) {
      const body = await readBody(response, 64 * 1024, { prefix });
      if (!check(mime === 'application/json' ? JSON.parse(body) : body)) {
        return { name, ok: false, reason: 'response did not meet the health contract' };
      }
    }
    return { name, ok: true };
  } catch {
    return { name, ok: false, reason: 'request or response body unavailable or invalid' };
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
  }
}

export async function inspectProductionHealth(env = process.env, fetchImpl = fetch) {
  const backend = httpsOrigin(env.PRODUCTION_BACKEND_URL, 'PRODUCTION_BACKEND_URL');
  const routing = httpsOrigin(env.PRODUCTION_ROUTING_SERVICE_URL, 'PRODUCTION_ROUTING_SERVICE_URL');
  if (backend === routing) throw new Error('The production backend and optimizer require distinct origins');
  const metricsToken = env.METRICS_TOKEN?.trim();
  const routingToken = env.PRODUCTION_ROUTING_SERVICE_INTERNAL_TOKEN?.trim();
  if (!metricsToken || !routingToken) throw new Error('Production metrics and routing monitor tokens are required');
  const json = 'application/json';
  const run = (config) => probe(fetchImpl, config);
  const [backendCheck, optimizerCheck, readinessCheck, metricsChecks] = await Promise.all([
    run({ name: 'Backend readiness', origin: backend, path: '/api/health/readiness', mime: json,
      check: isBackendReady }),
    run({ name: 'Road-network optimizer health', origin: routing, path: '/health', mime: json,
      check: (body) => body?.status === 'healthy' && body?.matrixMode === 'road_network' &&
        typeof body?.releaseSha === 'string' && /^[0-9a-f]{40}$/.test(body.releaseSha) }),
    run({ name: 'Authenticated road-network readiness', origin: routing, path: '/health/readiness', mime: json,
      header: { 'x-routing-service-token': routingToken }, check: (body) => validateRoutingReadiness(body).length === 0 }),
    (async () => {
      const anonymous = await run({ name: 'Anonymous metrics denial', origin: backend, path: '/api/metrics', statuses: [401, 403] });
      if (!anonymous.ok) return [anonymous];
      const authenticated = await run({ name: 'Authenticated Prometheus metrics', origin: backend, path: '/api/metrics', mime: 'text/plain',
        prefix: true, header: { 'x-metrics-token': metricsToken },
        check: (body) => prometheusTypeLine.test(body) });
      return [anonymous, authenticated];
    })(),
  ]);
  const checks = [backendCheck, optimizerCheck, readinessCheck, ...metricsChecks];
  return { ok: checks.length === 5 && checks.every(check => check.ok), checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  inspectProductionHealth().then((result) => {
    // Never emit origins, redirect locations, credentials or provider bodies.
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
