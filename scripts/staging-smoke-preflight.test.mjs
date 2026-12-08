import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { load } from 'js-yaml';

const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const steps = workflow.jobs.promote.steps;
const step = name => steps.find(item => item.name === name);
const preflight = step('Require strict staging smoke inputs before deployment');
const smoke = step('Run strict staging smoke');
const inputs = Object.fromEntries(Object.keys(smoke.env).map(name => [name, 'fixture-value-private']));
Object.assign(inputs, {
  TROVAN_RELEASE_TARGET: 'staging',
  STAGING_FRONTEND_URL: 'https://customer.example.test',
  STAGING_BACKEND_URL: 'https://api.example.test',
  STAGING_ROUTING_SERVICE_URL: 'https://optimizer.example.test',
  TROVAN_STAGING_ACCESS_ORIGINS: 'https://customer.example.test,https://api.example.test,https://optimizer.example.test',
  ROUTING_MATRIX_PROVIDER: 'osrm',
  ROUTING_MATRIX_ALLOW_FALLBACK: 'false',
  GEOCODING_PROVIDER: 'mapbox',
  GEOCODING_PERMANENT_ENABLED: 'true',
  GEOCODING_MONTHLY_REQUEST_LIMIT: '100',
  STRIPE_SECRET_KEY: 'sk_test_fixtureOnly',
  STRIPE_PRICE_LAUNCH: 'price_launchFixture',
  STRIPE_PRICE_SCALE: 'price_scaleFixture',
  STRIPE_ALLOW_TEST_EXERCISE: 'true',
  STAGING_WEBSITE_LEAD_EXERCISE: 'true',
  STAGING_LEAD_VERIFIED_INBOX: 'inbox@example.test',
  LEAD_INTAKE_EMAIL: 'inbox@example.test',
  STAGING_LEAD_THROTTLE_EXERCISE: 'true',
  R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  STAGING_FIXTURE_PRIMARY_ORG_ID: '10000000-0000-4000-8000-000000000001',
  STAGING_FIXTURE_SECOND_ORG_ID: '10000000-0000-4000-8000-000000000002',
  STAGING_FIXTURE_STAFF_ORG_ID: '10000000-0000-4000-8000-000000000003',
});

const denyFetch = 'data:text/javascript,globalThis.fetch=()=>{throw%20new%20Error("unexpected%20outbound%20request")}';
function run(script, env, preload = denyFetch) {
  const directory = mkdtempSync(join(tmpdir(), 'trovan-staging-env-test-'));
  const artifacts = join(directory, 'smoke-artifacts');
  try {
    const result = spawnSync(process.execPath, ['--import', preload,
      fileURLToPath(new URL(script, import.meta.url))],
    { env: { ...env, STAGING_SMOKE_DIR: artifacts }, encoding: 'utf8', timeout: 5_000 });
    assert.ifError(result.error);
    assert.equal(existsSync(artifacts), false, 'config-only outcomes must not write test artifacts');
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-value-private|sk_test_fixtureOnly|sk_live_fixtureOnly|unexpected outbound request/);
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('the strict staging input gate precedes every provider deploy and shares the exact smoke inputs', () => {
  assert.ok(preflight, 'missing strict pre-deploy configuration check');
  assert.equal(preflight.if, "steps.release_plan.outputs.verify_staging == 'true'");
  assert.deepEqual(preflight.env, smoke.env);
  assert.equal(preflight.run, 'node scripts/staging-smoke-preflight.mjs');
  assert.equal(preflight['continue-on-error'], undefined);
  assert.equal(workflow.jobs.promote.env, undefined, 'provider secrets are kept step-scoped');
  for (const name of ['Capture current provider versions', 'Deploy Render services at exact SHA',
    'Deploy customer Cloudflare assets', 'Deploy staff Cloudflare assets']) {
    assert.ok(steps.indexOf(preflight) < steps.indexOf(step(name)), name);
  }
});

test('preflight rejects unverified, production, and mismatched inboxes without any side effects', () => {
  for (const [invalid, name] of [
    [{ STAGING_LEAD_VERIFIED_INBOX: '' }, 'STAGING_LEAD_VERIFIED_INBOX'],
    [{ STAGING_LEAD_VERIFIED_INBOX: 'sales@trytrovan.com' }, 'STAGING_LEAD_VERIFIED_INBOX'],
    [{ LEAD_INTAKE_EMAIL: 'unverified@example.test' }, 'LEAD_INTAKE_EMAIL'],
  ]) {
    const result = run('./staging-smoke-preflight.mjs', { ...inputs, ...invalid });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, new RegExp(name));
    assert.doesNotMatch(result.stdout + result.stderr, /inbox@example.test|unverified@example.test|sales@trytrovan.com/);
  }
});

test('strict staging smoke will not start any exercise with sessions from the wrong organizations', () => {
  const fetchFixture = `
    globalThis.fetch = async (url, init) => {
      const target = new URL(url);
      if (target.origin !== 'https://api.example.test' || target.pathname !== '/api/auth/me' ||
          (init.method || 'GET') !== 'GET') {
        process.stderr.write('unexpected exercise attempt');
        return new Response(null, { status: 503 });
      }
      return Response.json({ data: { user: { id: 'private-fixture-user', sessionId: 'private-fixture-session',
        authProvider: 'workos', organizationId: '10000000-0000-4000-8000-000000000004', roles: ['OWNER'] } } });
    };
  `;
  // This test reaches the real CLI and explicitly allows no write, provider or
  // unrelated read requests. It uses fixture data and never leaves the process.
  const testInputs = {
    ...inputs,
    STAGING_AUTH_TOKEN: 'primary-only-token',
    STAGING_SECOND_ORG_AUTH_TOKEN: 'secondary-only-token',
    STAGING_DRIVER_AUTH_TOKEN: 'driver-only-token',
    STAGING_OPERATOR_AUTH_TOKEN: 'staff-only-token',
    STAGING_EXPIRED_AUTH_TOKEN: 'expired-only-token',
  };
  const result = run('./staging-smoke.mjs', testInputs, 'data:text/javascript,' + encodeURIComponent(fetchFixture));
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.checks.some(check => check.name === 'auth:fixture-primary' &&
    check.status === 'pass' && check.httpStatus === 200));
  assert.ok(report.checks.some(check => check.name === 'auth:staging-fixture-boundary' && check.status === 'fail'));
  assert.doesNotMatch(result.stdout + result.stderr, /unexpected exercise attempt|private-fixture|only-token|10000000-/);
});

test('configuration-only preflight succeeds without reads, writes, or echoed secret values', () => {
  const result = run('./staging-smoke-preflight.mjs', inputs);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, issues: [] });
});

test('configuration-only preflight rejects missing, malformed or reused fixture pins', () => {
  for (const patch of [
    { STAGING_FIXTURE_PRIMARY_ORG_ID: '' },
    { STAGING_FIXTURE_SECOND_ORG_ID: 'fixture-value-private' },
    { STAGING_FIXTURE_STAFF_ORG_ID: inputs.STAGING_FIXTURE_PRIMARY_ORG_ID },
  ]) {
    const result = run('./staging-smoke-preflight.mjs', { ...inputs, ...patch });
    assert.equal(result.status, 1);
    assert.ok(JSON.parse(result.stdout).issues.some(issue => issue.name.startsWith('STAGING_FIXTURE_')));
    assert.doesNotMatch(result.stdout, /10000000-/);
  }
});

test('strict staging smoke checks the real Staff list format before allowing exercises', () => {
  const tokens = {
    STAGING_AUTH_TOKEN: 'primary-only-token',
    STAGING_SECOND_ORG_AUTH_TOKEN: 'second-only-token',
    STAGING_DRIVER_AUTH_TOKEN: 'driver-only-token',
    STAGING_OPERATOR_AUTH_TOKEN: 'staff-only-token',
    STAGING_EXPIRED_AUTH_TOKEN: 'expired-only-token',
  };
  const items = [{ id: inputs.STAGING_FIXTURE_PRIMARY_ORG_ID }];
  const envelope = (data) => ({ data, meta: { request_id: 'synthetic-readback' }, error: null });
  const page = envelope({ items, total: 1, nextCursor: null });
  const staffIssue = 'staff fixture did not pass the guarded organization list';
  const tests = [
    { status: 403, expiry: 401, body: page, issue: staffIssue },
    { status: 200, expiry: 200, body: page, issue: 'the expired staging fixture was not denied' },
    { status: 200, expiry: 401, body: envelope({ items, total: 2, nextCursor: null }), issue: staffIssue },
    { status: 200, expiry: 401, body: envelope({ items: [{}], total: 1, nextCursor: null }), issue: staffIssue },
    { status: 200, expiry: 401, body: envelope({ items, total: 1, organizations: [], nextCursor: null }), issue: staffIssue },
    { status: 200, expiry: 401, body: page, cacheControl: 'public, max-age=60', issue: staffIssue },
  ];
  for (const { status, expiry, body, cacheControl = 'no-store', issue } of tests) {
    const fetchFixture = `
      globalThis.fetch = async (url, init) => {
        const target = new URL(url);
        const auth = new Headers(init.headers).get('authorization') || '';
        const actor = /^Bearer (primary|second|staff|driver|expired)-only-token$/.exec(auth)?.[1];
        if (target.origin === 'https://api.example.test' && (init.method || 'GET') === 'GET' && actor) {
          if (target.pathname === '/api/staff/organizations' && actor === 'staff') {
            return Response.json(${JSON.stringify(body)}, { status: ${status},
              headers: { 'cache-control': ${JSON.stringify(cacheControl)} } });
          }
          if (target.pathname === '/api/auth/me') {
            if (actor === 'expired') return new Response(null, { status: ${expiry} });
            const suffix = { primary: '1', second: '2', driver: '1', staff: '3' }[actor];
            return Response.json({ user: { authProvider: 'workos', id: actor, sessionId: 'session-' + actor,
              organizationId: '10000000-0000-4000-8000-00000000000' + suffix, roles: [actor === 'driver' ? 'DRIVER' : 'OWNER'] } });
          }
        }
        process.stderr.write('unexpected exercise attempt');
        return new Response(null, { status: 503 });
      };
    `;
    const result = run('./staging-smoke.mjs', { ...inputs, ...tokens }, 'data:text/javascript,' + encodeURIComponent(fetchFixture));
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    const check = report.checks.find(({ name }) => name === 'auth:staging-fixture-boundary');
    assert.deepEqual(check.issues, [issue]);
    assert.doesNotMatch(result.stdout + result.stderr, /unexpected exercise attempt|only-token|session-staff|10000000-/);
  }
});

test('staging preflight rejects missing test inputs, opt-ins and incompatible provider credentials', () => {
  const result = run('./staging-smoke-preflight.mjs', {
    ...inputs, STRIPE_SECRET_KEY: 'sk_live_fixtureOnly', STRIPE_PRICE_SCALE: '',
    R2_SECRET_ACCESS_KEY: '', STAGING_WEBSITE_LEAD_EXERCISE: 'false',
    GEOCODING_MONTHLY_REQUEST_LIMIT: '1e2',
  });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_PRICE_SCALE', 'R2_SECRET_ACCESS_KEY',
    'STAGING_WEBSITE_LEAD_EXERCISE', 'GEOCODING_MONTHLY_REQUEST_LIMIT']) {
    assert.ok(report.issues.some(issue => issue.name === name), name);
  }
});

test('preflight must not be considered successful with the strict probes disabled or a non-staging target', () => {
  const result = run('./staging-smoke-preflight.mjs', {
    ...inputs, TROVAN_RELEASE_TARGET: 'production', STAGING_SMOKE_ALLOW_PARTIAL: 'true',
    STAGING_REQUIRE_PROVIDER_CHECKS: 'false',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).issues.map(issue => issue.name).sort(),
    ['STAGING_REQUIRE_PROVIDER_CHECKS', 'STAGING_SMOKE_ALLOW_PARTIAL', 'TROVAN_RELEASE_TARGET']);
});

test('configuration preflight denies unsafe or misbound service origins', () => {
  const result = run('./staging-smoke-preflight.mjs', {
    ...inputs, STAGING_BACKEND_URL: 'https://other.example.test',
    R2_ENDPOINT: 'https://user:fixture-value-private@account.r2.cloudflarestorage.com',
  });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.issues.map(issue => issue.name).sort(), ['R2_ENDPOINT', 'TROVAN_STAGING_ACCESS_ORIGINS']);
});

test('direct strict smoke stops before any probe with the same missing storage input', () => {
  const result = run('./staging-smoke.mjs', { ...inputs, R2_ACCESS_KEY_ID: '' });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some(issue => issue.name === 'R2_ACCESS_KEY_ID'));
});
