import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readHostedWorkosConfig, requireHttpsOrigin, requireReleaseWorkosConfig } from './hosted-workos-config.mjs';

const env = Object.freeze({
  PLAYWRIGHT_BASE_URL: 'https://customer.staging.test',
  PLAYWRIGHT_SKIP_WEBSERVER: 'true',
  LAUNCH_AUDIT_API_URL: 'https://backend.staging.test',
  STAFF_FRONTEND_URL: 'https://staff.staging.test/',
  WORKOS_TEST_AUTH_ORIGIN: 'https://customer-auth.staging.test',
  STAFF_WORKOS_TEST_AUTH_ORIGIN: 'https://staff-auth.staging.test',
  WORKOS_TEST_EMAIL: 'customer@example.test',
  WORKOS_TEST_PASSWORD: 'synthetic customer password',
  STAFF_WORKOS_TEST_EMAIL: 'staff@example.test',
  STAFF_WORKOS_TEST_PASSWORD: 'synthetic staff password',
  STAGING_EXPIRED_AUTH_TOKEN: 'synthetic expired token',
  LAUNCH_AUDIT_AUTH_TOKEN: 'synthetic customer token',
  STAGING_DRIVER_AUTH_TOKEN: 'synthetic driver token',
});

const now = Math.floor(Date.now() / 1_000);
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const session = (origin, expires = now + 3_600, issued = now - 1) => JSON.stringify({
  origin,
  authorization: b64({ alg: 'RS256' }) + '.' + b64({ iat: issued, exp: expires }) + '.synthetic-signature',
  binding: 'synthetic-binding',
});
const protectedEnv = {
  ...env,
  TROVAN_STAGING_CUSTOMER_ACCESS_SESSION: session(env.PLAYWRIGHT_BASE_URL),
  TROVAN_STAGING_STAFF_ACCESS_SESSION: session('https://staff.staging.test'),
  TROVAN_STAGING_API_ACCESS_SESSION: session(env.LAUNCH_AUDIT_API_URL),
};

test('permits unconfigured preview runs but cannot skip the required release tests', () => {
  assert.equal(readHostedWorkosConfig({ PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5185' }, 'customer'), null);
  assert.equal(readHostedWorkosConfig({}, 'staff'), null);
  assert.throws(() => readHostedWorkosConfig({ TROVAN_REQUIRE_HOSTED_CUSTOMER_WORKOS: 'true' }, 'customer'),
    /Missing hosted WorkOS customer inputs: .*WORKOS_TEST_AUTH_ORIGIN/);
  assert.throws(() => readHostedWorkosConfig({ ...env, TROVAN_REQUIRE_HOSTED_STAFF_WORKOS: 'true',
    STAGING_DRIVER_AUTH_TOKEN: '  ' }, 'staff'), /Missing hosted WorkOS staff inputs: STAGING_DRIVER_AUTH_TOKEN$/);
  assert.throws(() => readHostedWorkosConfig({ ...env, TROVAN_REQUIRE_HOSTED_CUSTOMER_WORKOS: 'true',
    LAUNCH_AUDIT_AUTH_TOKEN: '' }, 'customer'), /Missing hosted WorkOS customer inputs: LAUNCH_AUDIT_AUTH_TOKEN$/);
  assert.throws(() => readHostedWorkosConfig({ ...env, WORKOS_TEST_AUTH_ORIGIN: '' }, 'customer'),
    /Missing hosted WorkOS customer inputs: WORKOS_TEST_AUTH_ORIGIN$/);
  assert.throws(() => requireReleaseWorkosConfig({ ...env, PLAYWRIGHT_SKIP_WEBSERVER: '' }),
    /must set PLAYWRIGHT_SKIP_WEBSERVER=true/);
});

test('selects separate staging app contexts without mixing test credentials', () => {
  assert.doesNotThrow(() => requireReleaseWorkosConfig(protectedEnv));
  const customer = readHostedWorkosConfig(env, 'customer');
  const staff = readHostedWorkosConfig(env, 'staff');
  assert.deepEqual(customer, { frontendOrigin: env.PLAYWRIGHT_BASE_URL, backendOrigin: env.LAUNCH_AUDIT_API_URL,
    authOrigin: env.WORKOS_TEST_AUTH_ORIGIN, email: env.WORKOS_TEST_EMAIL,
    password: env.WORKOS_TEST_PASSWORD, expiredToken: env.STAGING_EXPIRED_AUTH_TOKEN,
    customerToken: env.LAUNCH_AUDIT_AUTH_TOKEN, driverToken: env.STAGING_DRIVER_AUTH_TOKEN });
  assert.deepEqual(staff, { frontendOrigin: 'https://staff.staging.test', backendOrigin: env.LAUNCH_AUDIT_API_URL,
    authOrigin: env.STAFF_WORKOS_TEST_AUTH_ORIGIN, email: env.STAFF_WORKOS_TEST_EMAIL,
    password: env.STAFF_WORKOS_TEST_PASSWORD, customerToken: env.LAUNCH_AUDIT_AUTH_TOKEN,
    driverToken: env.STAGING_DRIVER_AUTH_TOKEN });
});

test('rejects paths, URL decoration, and app overlap before any provider action', () => {
  for (const value of ['', 'http://example.test', 'https://x.test/other/..', 'https://x.test/?',
    'https://x.test/#', 'https://x.test/#fragment', 'https://*,x.test', 'https://user:private@x.test',
    'https://x.test/?token=private']) {
    assert.throws(() => requireHttpsOrigin(value, 'TEST_ORIGIN'),
      /^Error: TEST_ORIGIN must be an explicit HTTPS origin without credentials, path, query or fragment$/);
  }
  assert.throws(() => requireReleaseWorkosConfig({ ...protectedEnv, STAFF_FRONTEND_URL: env.PLAYWRIGHT_BASE_URL }),
    /staff app, backend and AuthKit must use distinct origins/);
  assert.throws(() => requireReleaseWorkosConfig({ ...protectedEnv, STAFF_WORKOS_TEST_AUTH_ORIGIN: env.PLAYWRIGHT_BASE_URL }),
    /staff app, backend and AuthKit must use distinct origins/);
  assert.throws(() => requireReleaseWorkosConfig({ ...protectedEnv, WORKOS_TEST_AUTH_ORIGIN: env.STAFF_FRONTEND_URL }),
    /Customer AuthKit origin must not be the staff app origin/);
  assert.doesNotThrow(() => requireReleaseWorkosConfig({ ...protectedEnv, STAFF_WORKOS_TEST_AUTH_ORIGIN: env.WORKOS_TEST_AUTH_ORIGIN }));
});

test('requires two independently bound, short-lived Access cookie pairs, never global credentials', () => {
  assert.throws(() => requireReleaseWorkosConfig(env), /Missing.*CUSTOMER_ACCESS_SESSION/);
  for (const [audience, front] of [['customer', env.PLAYWRIGHT_BASE_URL], ['staff', 'https://staff.staging.test']]) {
    const config = readHostedWorkosConfig(protectedEnv, audience, { required: true });
    assert.deepEqual(config.accessCookies.map(({ url, name, httpOnly, secure, sameSite }) =>
      [url, name, httpOnly, secure, sameSite]), [front, env.LAUNCH_AUDIT_API_URL].flatMap((origin) =>
      ['CF_Authorization', 'CF_Binding'].map((name) => [origin + '/', name, true, true, 'Lax'])));
  }
  const key = 'TROVAN_STAGING_API_ACCESS_SESSION';
  for (const value of [
    session(env.WORKOS_TEST_AUTH_ORIGIN),
    session(env.LAUNCH_AUDIT_API_URL, now - 1),
    session(env.LAUNCH_AUDIT_API_URL, now + 12 * 3600),
    session(env.LAUNCH_AUDIT_API_URL, now + 3_600, now - 24 * 3600),
    protectedEnv[key].replace('synthetic-binding', 'synthetic;not-a-cookie'),
    JSON.stringify({ origin: env.LAUNCH_AUDIT_API_URL, authorization: 'secret-without-binding' }),
    'not-json-secret',
  ]) {
    assert.throws(() => requireReleaseWorkosConfig({ ...protectedEnv, [key]: value }),
      /^Error: Invalid hosted browser Access session: TROVAN_STAGING_API_ACCESS_SESSION$/);
  }
  const apiWithPort = env.LAUNCH_AUDIT_API_URL + ':8443';
  assert.throws(() => requireReleaseWorkosConfig({
    ...protectedEnv, LAUNCH_AUDIT_API_URL: apiWithPort, [key]: session(apiWithPort),
  }), /Invalid hosted browser Access session: TROVAN_STAGING_API_ACCESS_SESSION/);
});

test('CLI fails closed and never prints supplied URLs, passwords or tokens', () => {
  const script = fileURLToPath(new URL('./verify-hosted-workos-config.mjs', import.meta.url));
  const passed = spawnSync(process.execPath, [script], { env: protectedEnv, encoding: 'utf8' });
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /are present and origin-pinned/);
  const bad = spawnSync(process.execPath, [script], {
    env: { ...protectedEnv, STAFF_WORKOS_TEST_AUTH_ORIGIN: 'https://operator:private-value@staff-auth.staging.test' },
    encoding: 'utf8',
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /STAFF_WORKOS_TEST_AUTH_ORIGIN must be an explicit HTTPS origin/);
  assert.doesNotMatch(passed.stdout + passed.stderr + bad.stdout + bad.stderr, /staging\.test|private-value|synthetic/);
});

test('required mode fails in the Playwright collector instead of silently skipping either hosted gate', () => {
  const cli = fileURLToPath(new URL('../node_modules/@playwright/test/cli.js', import.meta.url));
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  for (const [audience, file] of [['customer', 'workos-hosted.spec.ts'], ['staff', 'workos-staff-hosted.spec.ts']]) {
    const result = spawnSync(process.execPath, [cli, 'test', 'e2e/' + file, '--project=chromium', '--list'], {
      cwd, encoding: 'utf8', timeout: 10_000,
      env: { PLAYWRIGHT_SKIP_WEBSERVER: 'true', ['TROVAN_REQUIRE_HOSTED_' + audience.toUpperCase() + '_WORKOS']: 'true' },
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, new RegExp('Missing hosted WorkOS ' + audience + ' inputs'));
  }
});
