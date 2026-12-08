import { pathToFileURL } from 'node:url';
import { makeReleaseFetch } from './protected-staging-fetch.mjs';
import { readBackendReleaseSha } from './backend-health-contract.mjs';

const shaPattern = /^[0-9a-f]{40}$/;
const reportedSha = value => typeof value === 'string' && shaPattern.test(value) ? value : 'unknown';

export function evaluateReleaseIdentity({
  expectedSha,
  backendRuntime,
  routingHealth,
  frontendHtml,
  staffHtml,
}) {
  const releaseMeta = /<meta\s+name=["']trovan-release-sha["']\s+content=["']([0-9a-f]{40})["']/i;
  const frontendMatch = String(frontendHtml || '').match(
    releaseMeta,
  );
  const staffMatch = String(staffHtml || '').match(releaseMeta);
  const observed = {
    backend: reportedSha(readBackendReleaseSha(backendRuntime)),
    routing: reportedSha(routingHealth?.releaseSha),
    frontend: reportedSha(frontendMatch?.[1]),
    staff: reportedSha(staffMatch?.[1]),
  };
  return {
    ok: shaPattern.test(expectedSha) && Object.values(observed).every((sha) => sha === expectedSha),
    expectedSha,
    observed,
  };
}

async function fetchIdentity(surface, url, releaseFetch, mode) {
  let response;
  try {
    response = await releaseFetch(url, {
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache' },
    });
  } catch {
    throw new Error(`${surface} release identity request failed`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${surface} release identity returned HTTP ${response.status}`);
  }
  try {
    return await (mode === 'json' ? response.json() : response.text());
  } catch {
    throw new Error(`${surface} release identity response was unreadable`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const once = args.length === 1 && args[0] === '--once';
  if (args.length && !once) throw new Error('Expected no arguments or --once');
  const expectedSha = String(process.env.RELEASE_SHA || '').trim();
  const backendUrl = String(process.env.BACKEND_URL || '').trim().replace(/\/+$/, '');
  const routingUrl = String(process.env.ROUTING_SERVICE_URL || '').trim().replace(/\/+$/, '');
  const frontendUrl = String(process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
  const staffUrl = String(process.env.STAFF_FRONTEND_URL || '').trim().replace(/\/+$/, '');
  if (!shaPattern.test(expectedSha)) {
    throw new Error('RELEASE_SHA must be a full lowercase 40-character commit SHA');
  }
  if (!backendUrl || !routingUrl || !frontendUrl || !staffUrl) {
    throw new Error('BACKEND_URL, ROUTING_SERVICE_URL, FRONTEND_URL, and STAFF_FRONTEND_URL are required');
  }
  const releaseFetch = makeReleaseFetch([backendUrl, routingUrl, frontendUrl, staffUrl]);
  const observe = async () => {
    const [backendRuntime, routingHealth, frontendHtml, staffHtml] = await Promise.all([
      fetchIdentity('Backend', `${backendUrl}/api/health/runtime`, releaseFetch, 'json'),
      fetchIdentity('Optimizer', `${routingUrl}/health`, releaseFetch, 'json'),
      fetchIdentity('Customer frontend', frontendUrl, releaseFetch, 'text'),
      fetchIdentity('Staff frontend', staffUrl, releaseFetch, 'text'),
    ]);
    return evaluateReleaseIdentity({ expectedSha, backendRuntime, routingHealth, frontendHtml, staffHtml });
  };
  if (once) {
    const observation = await observe();
    if (!observation.ok) {
      throw new Error(`Release identity did not match during the final check: ${JSON.stringify(observation)}`);
    }
    console.log(JSON.stringify(observation, null, 2));
    return;
  }

  const timeoutMs = Math.max(
    10_000,
    Math.min(Number(process.env.RELEASE_IDENTITY_TIMEOUT_MS || 300_000), 900_000),
  );
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await observe();
      if (last.ok) {
        console.log(JSON.stringify(last, null, 2));
        return;
      }
    } catch (error) {
      last = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error(
    `Release identity did not converge before timeout: ${JSON.stringify(last)}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
