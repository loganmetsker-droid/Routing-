import { pathToFileURL } from 'node:url';
import callbacks from '../backend/stage-callbacks.cjs';

const { callbackOrigin, callbackPaths, boundaryHeader } = callbacks;

const protectedKeys = ['BACKEND_URL', 'FRONTEND_URL', 'STAFF_FRONTEND_URL', 'ROUTING_SERVICE_URL'];

export function requireStageCallbackInputs(env) {
  const origins = protectedKeys.map(key => callbackOrigin(env[key]));
  const edgeOrigins = String(env.TROVAN_STAGING_ACCESS_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
  const origin = callbackOrigin(env.TROVAN_STAGING_CALLBACK_ORIGIN, [...origins, ...edgeOrigins]);
  if (env.POSTMARK_BOUNCE_WEBHOOK_URL !== origin + callbackPaths.postmark) {
    throw new Error('STAGE_CALLBACK_POSTMARK_URL_MISMATCH');
  }
  return origin;
}

export async function verifyStageCallbackBoundary(origin, fetchImpl = fetch) {
  const pinnedOrigin = callbackOrigin(origin);
  const cases = [
    ['private-health', 'GET', '/health', 404],
    ['customer-api', 'GET', '/api/jobs', 404],
    ['staff-bounce-readback', 'GET', callbackPaths.postmark, 405],
    ['browser-auth', 'POST', '/api/auth/workos/callback', 404],
    ...Object.entries(callbackPaths).map(([name, path]) => [name + '-no-credential', 'POST', path, 401]),
  ];
  for (const [name, method, path, status] of cases) {
    let response;
    try {
      response = await fetchImpl(pinnedOrigin + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(5_000),
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
      });
      await response.body?.cancel();
    } catch {
      throw new Error('Stage callback boundary probe failed: ' + name);
    }
    if (response.status !== status || response.headers.get(boundaryHeader) !== 'relay' ||
        !/\bno-store\b/i.test(response.headers.get('Cache-Control') || '') || response.headers.has('Location')) {
      throw new Error('Stage callback boundary denial not proved: ' + name);
    }
  }
  return cases.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const action = process.argv[2];
    if (process.argv.length !== 3 || !['--config', '--probe'].includes(action)) {
      throw new Error('Usage: node scripts/staging-callback-boundary.mjs --config|--probe');
    }
    const origin = requireStageCallbackInputs(process.env);
    if (action === '--probe') {
      const checks = await verifyStageCallbackBoundary(origin);
      console.log('Staging callback boundary: ' + checks + ' credential-free expected denials.');
    } else {
      console.log('Staging callback origin and Postmark route are separately pinned.');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
