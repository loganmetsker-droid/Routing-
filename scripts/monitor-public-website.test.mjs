import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inspectPublicWebsite } from './monitor-public-website.mjs';
import site from '../workers/site.mjs';

const productionOrigin = 'https://trytrovan.com';
const security = '/.well-known/security.txt';
const health = '/api/marketing-leads/health';
const paths = ['/', health, '/sitemap.xml', security];
const read = name => readFileSync(new URL(`../frontend/public/${name}`, import.meta.url), 'utf8');
const respond = (type, body, status = 200) => new Response(body, { status, headers: { 'Content-Type': type } });
const fixtures = {
  '/': () => respond('text/html', '<!doctype html><title>TryTrovan</title>'),
  [health]: () => respond('application/json; charset=UTF-8', '{"status":"ready"}'),
  '/sitemap.xml': () => respond('application/xml', read('sitemap.xml')),
  [security]: () => respond('text/plain; charset=utf-8', read('.well-known/security.txt')),
};

const run = (override = {}) => {
  const called = [];
  return inspectPublicWebsite(async (url, opts) => {
    assert.equal(url.origin, productionOrigin);
    assert.equal(url.search, '');
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.headers, undefined);
    assert.ok(opts.signal instanceof AbortSignal);
    called.push(url.pathname);
    return (override[url.pathname] || fixtures[url.pathname])();
  }).then(result => {
    assert.deepEqual(called.sort(), [...paths].sort());
    return result;
  });
};

test('anonymous monitor checks exactly four owned public routes without performing a lead submission', async () => {
  const result = await run();
  assert.ok(result.ok);
  assert.deepEqual(result.checks, paths.map(path => ({ path, ok: true })));
});

test('the actual website Worker reports configured versus degraded without querying D1 or sending mail', async () => {
  const configured = {
    // Only the health endpoint should run; the binding has no methods and the token is synthetic.
    LEADS_DB: {}, POSTMARK_SERVER_TOKEN: 'fixture-only',
    LEAD_INTAKE_FROM_EMAIL: 'sender@example.test', LEAD_INTAKE_EMAIL: 'inbox@example.test',
  };
  for (const [bindings, expected] of [[configured, true], [{}, false]]) {
    const result = await run({
      [health]: () => site.fetch(new Request(productionOrigin + health), bindings),
    });
    assert.equal(result.ok, expected);
    assert.equal(result.checks.find(check => check.path === health).ok, expected);
  }
});

test('independent findings report lead, XML and security contract failures without including content', async () => {
  const result = await run({
    [health]: () => respond('text/html', '<html>fixture-not-for-logs</html>'),
    '/sitemap.xml': () => respond('application/xml', '<html><urlset>fallback</urlset></html>'),
    [security]: () => respond('text/plain', 'Canonical: https://wrong.example.test/.well-known/security.txt'),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.filter(check => !check.ok).map(check => check.path), paths.slice(1));
  assert.doesNotMatch(JSON.stringify(result), /wrong\.example|fixture-not-for-logs|<html>/);
});

test('HTTP success with degraded health does not count, and redirects are not followed', async () => {
  const result = await run({
    '/': () => new Response(null, { status: 302, headers: { Location: 'https://wrong.example.test/path' } }),
    [health]: () => respond('application/json', '{"status":"degraded"}'),
  });
  assert.equal(result.ok, false);
  assert.match(result.checks[0].reason, /HTTP 302/);
  assert.equal(result.checks[1].ok, false);
  assert.equal(result.checks[2].ok, true);
  assert.doesNotMatch(JSON.stringify(result), /wrong\.example/);
});

test('network, upstream and oversized responses are failures, not skipped checks', async () => {
  const result = await run({
    '/': () => { throw new Error('fixture-not-for-logs'); },
    [health]: () => respond('application/json', '{"status":"degraded"}', 503),
    [security]: () => respond('text/plain', `Canonical: ${productionOrigin}${security}\n${'x'.repeat(20_000)}`),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.filter(check => !check.ok).map(check => check.reason),
    ['request failed or timed out', 'unexpected HTTP 503', 'response body unavailable or too large']);
  assert.doesNotMatch(JSON.stringify(result), /fixture-not-for-logs/);
});
