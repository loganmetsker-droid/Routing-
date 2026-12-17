import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  checkPersistenceBackend, checkWorkspaceResponse, requireFleetDriver, requireHostedTargets, readPersistenceCase, requirePersistenceActor, requireApplicationDenial,
} from './hosted-fleet-cases.mjs';

const website = 'https://customer-stage.trytrovan.com';
const staff = 'https://staff-stage.trytrovan.com';
const api = 'https://api-stage.trytrovan.com';
const org = '11111111-1111-4111-8111-111111111111';
const staging = { TROVAN_RELEASE_TARGET: 'staging', TROVAN_STAGING_ACCESS_ORIGINS: [website, api, staff].join(',') };
const local = { PLAYWRIGHT_LIVE_PERSISTENCE: 'true', PLAYWRIGHT_SKIP_WEBSERVER: 'true',
  PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:3004', LAUNCH_AUDIT_API_URL: 'http://127.0.0.1:3005',
  LAUNCH_AUDIT_EMAIL: 'operator@example.test', LAUNCH_AUDIT_PASSWORD: 'not-a-real-password' };

test('hosted browser checks refuse production, lookalikes, raw origins and unlisted staging siblings', () => {
  requireHostedTargets(staging, 'customer', website, api);
  requireHostedTargets(staging, 'staff', staff, api, website);
  for (const [env, front, back] of [
    [{ ...staging, TROVAN_RELEASE_TARGET: 'production' }, website, api],
    [staging, 'https://trytrovan.com', api], [staging, website, 'https://api.trytrovan.com'],
    [staging, website, 'https://api-stage.trytrovan.com.example.test'],
    [staging, website, 'https://raw-stage.onrender.com'],
    [staging, website, 'https://unapproved-stage.trytrovan.com'],
    [staging, website, 'https://staff-stage.trytrovan.com'],
  ]) assert.throws(() => requireHostedTargets(env, 'customer', front, back), /staging/);
  assert.throws(() => requireHostedTargets(staging, 'staff', staff, api, 'https://trytrovan.com'), /staging/);
});

test('persistence defaults off; isolated local password fixture cannot become a hosted write', () => {
  assert.equal(readPersistenceCase({}), null);
  const config = readPersistenceCase(local);
  assert.equal(config.mode, 'local');
  assert.equal(config.backendOrigin, local.LAUNCH_AUDIT_API_URL);
  for (const overrides of [{ PLAYWRIGHT_BASE_URL: website }, { LAUNCH_AUDIT_API_URL: api },
    { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1.evil.test:3004' }, { LAUNCH_AUDIT_PASSWORD: '' },
    { LAUNCH_AUDIT_EMAIL: '' }, { PLAYWRIGHT_SKIP_WEBSERVER: '' }, { TROVAN_REQUIRE_HOSTED_PERSISTENCE: 'true' },
    { LAUNCH_AUDIT_API_URL: 'http://127.0.0.1:3005/login?token=x' }]) {
    assert.throws(() => readPersistenceCase({ ...local, ...overrides }));
  }
});

test('requested hosted persistence without write consent or pinned synthetic organization fails before sign-in', () => {
  const env = { ...staging, TROVAN_REQUIRE_HOSTED_PERSISTENCE: 'true' };
  assert.throws(() => readPersistenceCase(env), /TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES/);
  assert.throws(() => readPersistenceCase({ ...env, TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES: 'true' }), /STAGING_FIXTURE_PRIMARY_ORG_ID/);
  assert.throws(() => readPersistenceCase({ ...env, TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES: 'true',
    STAGING_FIXTURE_PRIMARY_ORG_ID: org }), /Missing hosted WorkOS customer inputs/);
});

test('strict collector prepares exactly four protected cases without launching a browser or contacting an origin', () => {
  const now = Math.floor(Date.now() / 1000);
  const stagingCookie = origin => JSON.stringify({ origin, binding: 'synthetic-binding',
    authorization: 'header.' + Buffer.from(JSON.stringify({ iat: now - 2, exp: now + 300 })).toString('base64url') + '.synthetic' });
  const env = { ...staging, PLAYWRIGHT_BASE_URL: website, LAUNCH_AUDIT_API_URL: api, STAFF_FRONTEND_URL: staff,
    PLAYWRIGHT_SKIP_WEBSERVER: 'true', RELEASE_SHA: 'a'.repeat(40), STAGING_FIXTURE_PRIMARY_ORG_ID: org,
    TROVAN_REQUIRE_HOSTED_CUSTOMER_WORKOS: 'true', TROVAN_REQUIRE_HOSTED_STAFF_WORKOS: 'true',
    TROVAN_REQUIRE_HOSTED_PERSISTENCE: 'true', TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES: 'true',
    WORKOS_TEST_AUTH_ORIGIN: 'https://customer-auth.example.test', STAFF_WORKOS_TEST_AUTH_ORIGIN: 'https://staff-auth.example.test',
    WORKOS_TEST_EMAIL: 'buyer@example.test', WORKOS_TEST_PASSWORD: 'synthetic-only',
    STAFF_WORKOS_TEST_EMAIL: 'employee@example.test', STAFF_WORKOS_TEST_PASSWORD: 'synthetic-only',
    STAGING_EXPIRED_AUTH_TOKEN: 'expired-fixture', LAUNCH_AUDIT_AUTH_TOKEN: 'owner-fixture', STAGING_DRIVER_AUTH_TOKEN: 'driver-fixture',
    TROVAN_STAGING_CUSTOMER_ACCESS_SESSION: stagingCookie(website), TROVAN_STAGING_STAFF_ACCESS_SESSION: stagingCookie(staff),
    TROVAN_STAGING_API_ACCESS_SESSION: stagingCookie(api) };
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cli = fileURLToPath(new URL('../node_modules/@playwright/test/cli.js', import.meta.url));
  const args = [cli, 'test', 'e2e/live-persistence.spec.ts', 'e2e/workos-hosted.spec.ts', 'e2e/workos-staff-hosted.spec.ts',
    '--project=chromium', '--list'];
  const valid = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(valid.status, 0);
  assert.match(valid.stdout, /Total: 4 tests in 3 files/);
  const refused = spawnSync(process.execPath, args, { cwd: root, env: { ...env, TROVAN_RELEASE_TARGET: 'production' },
    encoding: 'utf8', timeout: 15_000 });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /approved protected staging targets/);
  assert.doesNotMatch(valid.stdout + refused.stdout + refused.stderr, /synthetic-only|synthetic-binding|owner-fixture/);
});

test('only the independently pinned synthetic fleet administrator may perform persistence writes', () => {
  const user = { id: 'user-a', organizationId: org, sessionId: 'session-a', roles: ['ADMIN'], authProvider: 'workos' };
  assert.equal(requirePersistenceActor({ data: { user } }, org).id, user.id);
  assert.throws(() => requirePersistenceActor({ data: { user: { ...user, organizationId: undefined } } }, undefined));
  for (const patch of [{ organizationId: 'other' }, { roles: ['DRIVER'] }, { sessionId: '' }, { authProvider: 'local' }, { id: '' }]) {
    assert.throws(() => requirePersistenceActor({ data: { user: { ...user, ...patch } } }, org));
  }
});

test('two denials from the same token cannot prove separate dispatcher and driver roles', () => {
  const owner = { id: 'user-owner', organizationId: org, sessionId: 'owner-session', roles: ['OWNER'], authProvider: 'workos' };
  const driver = { ...owner, id: 'user-driver', sessionId: 'driver-session', roles: ['DRIVER'] };
  requireFleetDriver({ data: { user: driver } }, owner);
  for (const patch of [owner, { id: owner.id }, { sessionId: owner.sessionId }, { organizationId: 'elsewhere' },
    { roles: ['OWNER', 'DRIVER'] }, { authProvider: 'local-config' }]) {
    assert.throws(() => requireFleetDriver({ data: { user: { ...driver, ...patch } } }, owner), /driver-only/);
  }
});

const route = { id: 'synthetic-run' };
const stop = { id: 'synthetic-stop', routeId: route.id };
const board = { ok: true, items: [route], total: 1, routeRunStops: [stop], exceptions: [], dispatchReadiness: {} };
const driver = { ok: true, items: [{ routeRun: route, stops: [stop] }], total: 1, driver: { id: 'synthetic-driver' } };
test('board and driver must report the same persisted route and stop, not just a visible shell', async () => {
  const boardPairs = await checkWorkspaceResponse('dispatcher', 200, 'application/json; charset=utf-8', { data: board });
  const driverPairs = await checkWorkspaceResponse('driver', 200, 'application/json', { data: driver }, boardPairs);
  assert.equal(driverPairs.size, 1);
  assert.throws(() => checkWorkspaceResponse('driver', 200, 'application/json', { data: driver }, new Set(['wrong'])));
});

test('apparent API success cannot be an Access redirect, error envelope, empty seed, HTML login or stale shell', () => {
  for (const [status, type, payload] of [
    [302, 'application/json', { data: board }], [404, 'application/json', { data: board }],
    [503, 'application/json', { data: board }], [200, 'text/html', '<form>Sign in</form>'],
    [200, 'application/json', { data: null }], [200, 'application/json', { data: board, error: { code: 'unavailable' } }],
    [200, 'application/json', { data: { ...board, items: [], total: 0 } }],
    [200, 'application/json', { data: { ...board, total: 0 } }],
    [200, 'application/json', { data: { ...board, routeRunStops: [{ ...stop, routeId: 'not-on-board' }] } }],
  ]) assert.throws(() => checkWorkspaceResponse('dispatcher', status, type, payload));
});

const apiResponse = (status, type, payload) => ({
  status: () => status, headers: () => ({ 'content-type': type }), json: async () => payload,
});

test('403 at Access, 302 to login or an HTML 401 cannot substitute for application denial', async () => {
  const body = { data: null, meta: { request_id: 'synthetic' }, error: { code: 'Forbidden' } };
  await requireApplicationDenial(apiResponse(403, 'application/json', body), 403);
  for (const [status, type, payload] of [[302, 'text/html', 'login'], [403, 'text/html', 'Access denied'],
    [403, 'application/json', {}], [401, 'application/json', body]]) {
    await assert.rejects(requireApplicationDenial(apiResponse(status, type, payload), 403), /Trovan API denial/);
  }
});

test('an unavailable backend, API 404/503, Access redirect or 200 sign-in page blocks writes without printing the destination', async () => {
  for (const outcome of [
    new Error('private-url'), apiResponse(404, 'application/json', {}), apiResponse(503, 'application/json', {}),
    apiResponse(302, 'text/html', null), apiResponse(200, 'text/html', '<form>private-address</form>'),
    apiResponse(200, 'application/json', { data: {}, error: { details: 'private-json' } }),
  ]) {
    const calls = [];
    const request = { get: async (url, opts) => { calls.push([url, opts]); if (outcome instanceof Error) throw outcome; return outcome; } };
    await assert.rejects(checkPersistenceBackend(request, { mode: 'hosted', backendOrigin: api }), {
      message: 'Required API result is unavailable, redirected or not successful JSON',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], api + '/api/health/readiness');
    assert.equal(calls[0][1].maxRedirects, 0);
  }
});

test('only the exact ready release with WorkOS and local-login disabled can precede a hosted persistence write', async () => {
  const sha = 'a'.repeat(40);
  for (const [expected, state, actualSha, localLoginAllowed] of [
    [true, 'ok', sha, false], [false, 'error', sha, false], [false, 'ok', 'b'.repeat(40), false], [false, 'ok', sha, true],
  ]) {
    const payloads = [{ status: state }, { runtime: { release: { sha: actualSha } } },
      { auth: { preferredProvider: 'workos', configured: true, localLoginAllowed } }];
    const request = { get: async () => apiResponse(200, 'application/json', { data: payloads.shift() }) };
    const result = checkPersistenceBackend(request, { mode: 'hosted', backendOrigin: api, releaseSha: sha });
    if (expected) await result;
    else await assert.rejects(result);
  }
});
