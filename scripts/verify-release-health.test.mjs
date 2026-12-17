import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';
import { verifyReleaseHealth } from './verify-release-health.mjs';

const origins = {
  BACKEND_URL: 'https://api.staging.example.test',
  ROUTING_SERVICE_URL: 'https://routing.staging.example.test',
  FRONTEND_URL: 'https://app.staging.example.test',
  STAFF_FRONTEND_URL: 'https://staff.staging.example.test',
};
const stage = {
  ...origins,
  TROVAN_RELEASE_TARGET: 'staging',
  TROVAN_STAGING_ACCESS_ORIGINS: Object.values(origins).join(','),
  TROVAN_STAGING_ACCESS_CLIENT_ID: 'fixture-client',
  TROVAN_STAGING_ACCESS_CLIENT_SECRET: 'fixture-secret',
};
const secureStaff = {
  'content-type': 'text/html',
  'permissions-policy': 'camera=(), geolocation=()',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none';",
};

function fixture({ protectedMode = true, anonAllowed = false, sitemapType = 'application/xml', sitemapBody,
  driverPolicy = 'geolocation=(self)', otherPolicy = 'geolocation=()',
  staffHeaders = secureStaff, backendStatus = 200, backendBody = { data: { status: 'ok' }, error: null } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const headers = new Headers(init.headers);
    const access = headers.get('cf-access-client-secret') === 'fixture-secret';
    assert.equal(init.redirect, 'manual');
    assert.equal(headers.has('cf-access-client-id'), access);
    calls.push({ origin: url.origin, path: url.pathname, access });
    if (protectedMode && !access && !anonAllowed) {
      return new Response(null, { status: 302, headers: {
        Location: 'https://test-team.cloudflareaccess.com/cdn-cgi/access/login/staging',
      } });
    }
    if (url.pathname === '/sitemap.xml') {
      return new Response(sitemapBody ?? '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>',
        { headers: { 'content-type': sitemapType } });
    }
    if (url.origin === origins.STAFF_FRONTEND_URL) return new Response('staff', { headers: staffHeaders });
    if (url.origin === origins.FRONTEND_URL) {
      assert.equal(headers.get('accept'), 'text/html');
      return new Response('customer', { headers: { 'content-type': 'text/html; charset=utf-8',
        'permissions-policy': url.pathname === '/driver/route-runs/policy-probe' ? driverPolicy : otherPolicy } });
    }
    if (url.origin === origins.BACKEND_URL) {
      assert.equal(url.pathname, '/api/health/readiness');
      return Response.json(backendBody, { status: backendStatus });
    }
    return new Response('healthy');
  };
  return { calls, fetchImpl, attempts: 1, delayMs: 0 };
}

test('proves authenticated release health and anonymous denial across all staging surfaces', async () => {
  const f = fixture();
  assert.deepEqual(await verifyReleaseHealth(stage, f), { ok: true, checked: 7, anonymousDenials: 6 });
  assert.deepEqual(new Set(f.calls.filter((call) => !call.access).map((call) => call.origin)), new Set(Object.values(origins)));
  assert.equal(f.calls.filter((call) => call.access && call.path === '/sitemap.xml').length, 1);
});

test('rejects a staging host accessible without an edge identity even when all authenticated checks pass', async () => {
  await assert.rejects(verifyReleaseHealth(stage, fixture({ anonAllowed: true })), /anonymous access denial/);
});

test('rejects missing or overly broad location permission and duplicate policy directives', async () => {
  for (const driverPolicy of ['', 'geolocation=()', 'geolocation=*', 'geolocation=(self), geolocation=()']) {
    await assert.rejects(verifyReleaseHealth(stage, fixture({ driverPolicy })), /Driver run document.*geolocation/);
  }
  await assert.rejects(verifyReleaseHealth(stage, fixture({ otherPolicy: 'geolocation=(self)' })), /geolocation/);
  await assert.rejects(verifyReleaseHealth(stage, fixture({ staffHeaders: {
    ...secureStaff, 'permissions-policy': 'geolocation=(self)',
  } })), /Staff entry point.*geolocation/);
});

test('production keeps the same health, sitemap and staff framing gates without consuming Access tokens', async () => {
  const production = { ...origins, TROVAN_RELEASE_TARGET: 'production' };
  const f = fixture({ protectedMode: false });
  assert.deepEqual(await verifyReleaseHealth(production, f), { ok: true, checked: 7, anonymousDenials: 0 });
  assert.ok(f.calls.every((call) => !call.access));
  await assert.rejects(verifyReleaseHealth(production, fixture({ protectedMode: false, backendStatus: 503 })), /Backend readiness.*503/);
  await assert.rejects(verifyReleaseHealth(production, fixture({ protectedMode: false,
    backendBody: { status: 'ok', data: { status: 'error' }, error: null } })), /Backend readiness.*did not prove/);
  await assert.rejects(verifyReleaseHealth(production, fixture({ protectedMode: false,
    backendBody: { data: { status: 'ok', padding: 'x'.repeat(65_536) }, error: null } })), /Backend readiness.*did not prove/);
  await assert.rejects(verifyReleaseHealth(production, fixture({ protectedMode: false, sitemapType: 'text/html' })), /sitemap XML content type/);
  await assert.rejects(verifyReleaseHealth(production, fixture({ protectedMode: false, sitemapBody: '<html><urlset>x</urlset></html>' })), /sitemap urlset/);
  await assert.rejects(verifyReleaseHealth(production, fixture({ protectedMode: false, staffHeaders: {} })), /anti-framing/);
});

test('workflow validates Access before deploying and keeps machine credentials out of builds and browsers', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.promote.steps;
  const preflight = steps.find((step) => step.name === 'Require protected staging service probe inputs');
  assert.equal(preflight.if, "inputs.target == 'staging'");
  for (const name of ['Deploy Render services at exact SHA', 'Deploy customer Cloudflare assets', 'Deploy staff Cloudflare assets']) {
    assert.ok(steps.findIndex((step) => step.name === name) > steps.indexOf(preflight));
  }
  for (const step of steps.filter((candidate) => candidate.env?.TROVAN_STAGING_ACCESS_CLIENT_SECRET)) {
    assert.match(step.name, /probe inputs|immutable release health|exact SHA on every|deployed HTML|strict staging smoke|^Verify Render readiness before deploying frontends$|^Reconfirm staging identity after hosted tests$/);
    assert.match(step.env.TROVAN_STAGING_ACCESS_CLIENT_SECRET, /inputs.target == 'staging'/);
  }
});

test('browser Access pairs only reach stage preflight and their own audience suite', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const expected = {
    'Require hosted WorkOS browser inputs': ['API', 'CUSTOMER', 'STAFF'],
    'Run authenticated hosted Playwright gate': ['API', 'CUSTOMER'],
    'Run hosted staff WorkOS gate': ['API', 'STAFF'],
  };
  for (const step of workflow.jobs.promote.steps) {
    const scope = Object.keys(step.env ?? {}).flatMap((key) =>
      /^TROVAN_STAGING_(API|CUSTOMER|STAFF)_ACCESS_SESSION$/.exec(key)?.[1] ?? []).sort();
    assert.deepEqual(scope, expected[step.name] ?? [], step.name);
    if (scope.length) assert.equal(step.if, "steps.release_plan.outputs.verify_staging == 'true'");
  }
});
