import { pathToFileURL } from 'node:url';
import { evaluateReleaseIdentity } from './verify-release-identity.mjs';
import { readBackendReleaseSha } from './backend-health-contract.mjs';

function requireHttpsOrigin(value, label) {
  let url;
  try { url = new URL(String(value || '')); }
  catch { throw new Error(`${label} must be a configured HTTPS origin`); }
  if (url.protocol !== 'https:' || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${label} must be a configured HTTPS origin`);
  }
  return url.origin;
}

export function validateMonitorOrigins(config) {
  const origins = {
    frontend: requireHttpsOrigin(config.frontendUrl, 'PRODUCTION_FRONTEND_URL'),
    staff: requireHttpsOrigin(config.staffUrl, 'PRODUCTION_STAFF_FRONTEND_URL'),
    backend: requireHttpsOrigin(config.backendUrl, 'PRODUCTION_BACKEND_URL'),
    routing: requireHttpsOrigin(config.routingUrl, 'PRODUCTION_ROUTING_SERVICE_URL'),
  };
  if (origins.staff === origins.frontend) {
    throw new Error('The staff portal must have a separate origin from the customer frontend');
  }
  return origins;
}

async function requireResponse(fetcher, url) {
  const response = await fetcher(url, {
    redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response;
}

export async function inspectProductionRelease(config, fetcher = fetch) {
  const origins = validateMonitorOrigins(config);
  const [backend, routing, frontend, staff] = await Promise.all([
    requireResponse(fetcher, `${origins.backend}/api/health/runtime`),
    requireResponse(fetcher, `${origins.routing}/health`),
    requireResponse(fetcher, origins.frontend),
    requireResponse(fetcher, origins.staff),
  ]);
  const [backendRuntime, routingHealth, frontendHtml, staffHtml] = await Promise.all([
    backend.json(), routing.json(), frontend.text(), staff.text(),
  ]);
  const expectedSha = readBackendReleaseSha(backendRuntime);
  if (!expectedSha) {
    throw new Error('The backend did not report a valid release SHA');
  }
  const identity = evaluateReleaseIdentity({
    expectedSha, backendRuntime, routingHealth, frontendHtml, staffHtml,
  });
  if (!identity.ok) {
    throw new Error(`Production release identity differs across surfaces: ${JSON.stringify(identity.observed)}`);
  }
  const frameOptions = staff.headers.get('x-frame-options')?.trim().toUpperCase();
  const csp = staff.headers.get('content-security-policy') || '';
  if (frameOptions !== 'DENY' || !/(?:^|;)\s*frame-ancestors\s+'none'\s*(?:;|$)/i.test(csp)) {
    throw new Error('The staff portal is missing anti-framing response headers');
  }
  return identity;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  inspectProductionRelease({
    frontendUrl: process.env.PRODUCTION_FRONTEND_URL,
    staffUrl: process.env.PRODUCTION_STAFF_FRONTEND_URL,
    backendUrl: process.env.PRODUCTION_BACKEND_URL,
    routingUrl: process.env.PRODUCTION_ROUTING_SERVICE_URL,
  }).then(({ expectedSha }) => {
    console.log(`Production release identity and staff origin passed for ${expectedSha}`);
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
