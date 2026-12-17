import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateReleaseIdentity } from './verify-release-identity.mjs';

const sha = 'a'.repeat(40);

test('accepts the same immutable SHA from all four deployed surfaces', () => {
  assert.equal(
    evaluateReleaseIdentity({
      expectedSha: sha,
      backendRuntime: { runtime: { release: { sha } } },
      routingHealth: { releaseSha: sha },
      frontendHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
      staffHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
    }).ok,
    true,
  );
});

test('rejects an old backend, routing, or frontend release', () => {
  const result = evaluateReleaseIdentity({
    expectedSha: sha,
    backendRuntime: { runtime: { release: { sha: 'b'.repeat(40) } } },
    routingHealth: { releaseSha: sha },
    frontendHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
    staffHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
  });
  assert.equal(result.ok, false);
  assert.equal(result.observed.backend, 'b'.repeat(40));
});

test('does not use a top-level SHA when the backend envelope is ambiguous or reports an error', () => {
  for (const backendRuntime of [
    { runtime: { release: { sha } }, data: null, error: null },
    { data: { runtime: { release: { sha } } }, error: { code: 'UNAVAILABLE' } },
  ]) {
    const result = evaluateReleaseIdentity({
      expectedSha: sha, backendRuntime, routingHealth: { releaseSha: sha },
      frontendHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
      staffHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
    });
    assert.equal(result.ok, false);
    assert.equal(result.observed.backend, 'unknown');
  }
});

test('rejects an old or missing staff release', () => {
  for (const staffHtml of [
    `<meta name="trovan-release-sha" content="${'b'.repeat(40)}" />`,
    '<html><head></head></html>',
  ]) {
    const result = evaluateReleaseIdentity({
      expectedSha: sha,
      backendRuntime: { runtime: { release: { sha } } },
      routingHealth: { releaseSha: sha },
      frontendHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
      staffHtml,
    });
    assert.equal(result.ok, false);
    assert.notEqual(result.observed.staff, sha);
  }
});

test('only valid release identifiers appear in the observation report', () => {
  const payload = evaluateReleaseIdentity({
    expectedSha: sha,
    backendRuntime: { runtime: { release: { sha: 'synthetic provider diagnostic' } } },
    routingHealth: { releaseSha: { detail: 'do not print this' } },
    frontendHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
    staffHtml: `<meta name="trovan-release-sha" content="${sha}" />`,
  });
  assert.equal(payload.ok, false);
  assert.equal(payload.observed.backend, 'unknown');
  assert.equal(payload.observed.routing, 'unknown');
});

const origins = {
  BACKEND_URL: 'https://api.stage.example.test',
  ROUTING_SERVICE_URL: 'https://optimizer.stage.example.test',
  FRONTEND_URL: 'https://customer.stage.example.test',
  STAFF_FRONTEND_URL: 'https://staff.stage.example.test',
};
function checkOnce(runningStaffSha) {
  const importedFixture = `
    let calls = 0;
    const reviewed = new Set(process.env.TROVAN_STAGING_ACCESS_ORIGINS.split(','));
    globalThis.fetch = async (value, init) => {
      calls++;
      const url = new URL(value);
      if (calls > 4 || !reviewed.has(url.origin) || init.redirect !== 'manual' ||
          new Headers(init.headers).get('CF-Access-Client-Secret') !== 'test-access-secret' ||
          new Headers(init.headers).get('Cache-Control') !== 'no-cache') {
        throw new Error('unexpected test network call');
      }
      const sha = process.env.RELEASE_SHA;
      if (url.origin === process.env.BACKEND_URL && url.pathname === '/api/health/runtime') {
        return Response.json({ data: { runtime: { release: { sha } } }, error: null });
      }
      if (url.origin === process.env.ROUTING_SERVICE_URL && url.pathname === '/health') {
        return Response.json({ releaseSha: sha });
      }
      if (url.pathname !== '/') throw new Error('unexpected path');
      const live = url.origin === process.env.STAFF_FRONTEND_URL ? process.env.TEST_STAFF_SHA : sha;
      return new Response('<meta name="trovan-release-sha" content="' + live + '" />');
    };
    process.on('exit', () => process.stderr.write('Fixture reads: ' + calls + '\\n'));
  `;
  return spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(importedFixture),
    fileURLToPath(new URL('./verify-release-identity.mjs', import.meta.url)), '--once',
  ], {
    env: {
      ...origins, RELEASE_SHA: sha, TROVAN_RELEASE_TARGET: 'staging', TEST_STAFF_SHA: runningStaffSha,
      TROVAN_STAGING_ACCESS_ORIGINS: Object.values(origins).join(','),
      TROVAN_STAGING_ACCESS_CLIENT_ID: 'test-access-id', TROVAN_STAGING_ACCESS_CLIENT_SECRET: 'test-access-secret',
    },
    encoding: 'utf8', timeout: 2_500,
  });
}

test('final identity CLI does one fresh check and fails without retry when a surface changed', () => {
  const match = checkOnce(sha);
  assert.ifError(match.error);
  assert.equal(match.status, 0, match.stderr);
  assert.equal(JSON.parse(match.stdout).ok, true);
  assert.match(match.stderr, /Fixture reads: 4/);
  const mismatch = checkOnce('b'.repeat(40));
  assert.ifError(mismatch.error);
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /did not match during the final check/);
  assert.match(mismatch.stderr, /Fixture reads: 4/);
  assert.doesNotMatch(match.stderr + mismatch.stderr + match.stdout, /test-access-secret/);
});
