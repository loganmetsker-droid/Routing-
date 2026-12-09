import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectProductionRelease, validateMonitorOrigins } from './monitor-release-identity.mjs';

const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const origins = {
  frontendUrl: 'https://app.example.test',
  staffUrl: 'https://staff.example.test',
  backendUrl: 'https://api.example.test',
  routingUrl: 'https://routing.example.test',
};

function fixture(overrides = {}) {
  const response = new Map([
    [`${origins.backendUrl}/api/health/runtime`, new Response(JSON.stringify({
      data: { runtime: { release: { sha: overrides.backendSha ?? sha } } }, error: null,
    }), { headers: { 'content-type': 'application/json' } })],
    [`${origins.routingUrl}/health`, new Response(JSON.stringify({
      releaseSha: overrides.routingSha ?? sha,
    }), { headers: { 'content-type': 'application/json' } })],
    [origins.frontendUrl, new Response(`<meta name="trovan-release-sha" content="${overrides.frontendSha ?? sha}">`,
      { headers: { 'content-type': 'text/html' } })],
    [origins.staffUrl, new Response(`<meta name="trovan-release-sha" content="${overrides.staffSha ?? sha}">`,
      { headers: {
        'content-type': 'text/html',
        'x-frame-options': overrides.frameOptions ?? 'DENY',
        'content-security-policy': overrides.csp ?? "default-src 'self'; frame-ancestors 'none'",
      } })],
  ]);
  return async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    const item = response.get(url);
    if (!item) throw new Error(`Unexpected URL: ${url}`);
    return item;
  };
}

test('monitors all four surfaces and a separately framed staff portal at one SHA', async () => {
  const result = await inspectProductionRelease(origins, fixture());
  assert.equal(result.ok, true);
  assert.equal(result.expectedSha, sha);
  assert.deepEqual(result.observed, {
    backend: sha, routing: sha, frontend: sha, staff: sha,
  });
});

test('fails closed for a missing staff origin, an insecure origin, or a shared customer origin', () => {
  assert.throws(() => validateMonitorOrigins({ ...origins, staffUrl: '' }), /PRODUCTION_STAFF_FRONTEND_URL/);
  assert.throws(() => validateMonitorOrigins({ ...origins, staffUrl: 'http://staff.example.test' }), /HTTPS origin/);
  assert.throws(() => validateMonitorOrigins({ ...origins, staffUrl: origins.frontendUrl }), /separate origin/);
  assert.throws(() => validateMonitorOrigins({ ...origins, staffUrl: 'https://staff.example.test/path' }), /HTTPS origin/);
});

test('fails closed for unknown backend identity or any surface drift', async () => {
  await assert.rejects(inspectProductionRelease(origins, fixture({ backendSha: 'unknown' })),
    /valid release SHA/);
  for (const changed of ['routingSha', 'frontendSha', 'staffSha']) {
    await assert.rejects(inspectProductionRelease(origins, fixture({ [changed]: otherSha })),
      /release identity differs/);
  }
});

test('fails closed for missing anti-framing protection or an unavailable staff site', async () => {
  await assert.rejects(inspectProductionRelease(origins, fixture({ frameOptions: 'SAMEORIGIN' })),
    /anti-framing/);
  await assert.rejects(inspectProductionRelease(origins, fixture({ csp: "default-src 'self'" })),
    /anti-framing/);
  await assert.rejects(inspectProductionRelease(origins, async (url, options) => {
    if (url === origins.staffUrl) return new Response('Unavailable', { status: 503 });
    return fixture()(url, options);
  }), /staff\.example\.test returned HTTP 503/);
});
