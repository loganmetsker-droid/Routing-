import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';
import { inspectProductionHealth } from './monitor-production-health.mjs';

const workflow = load(readFileSync(new URL('../.github/workflows/production-monitor.yml', import.meta.url), 'utf8'));
const smoke = workflow.jobs.smoke.steps.find((step) => step.name === 'Verify API, road-network readiness, and metrics');
const identity = workflow.jobs.smoke.steps.find((step) => step.name === 'Verify separate staff origin and matching release identity');

test('public website checks run even if product configuration or health fails', () => {
  const website = workflow.jobs.website;
  assert.ok(website, 'the public website needs its own monitor job');
  assert.equal(website.needs, undefined);
  assert.equal(website.environment, undefined);
  assert.equal(website.if, undefined);
  assert.equal(workflow.jobs.smoke.needs, undefined);
  assert.ok(website.steps.some((step) => step.run === 'node scripts/monitor-public-website.mjs'));
  assert.doesNotMatch(JSON.stringify(website), /secrets\.|vars\.PRODUCTION_|PRODUCTION_BACKEND_URL/);
  assert.deepEqual(workflow.on.schedule, [{ cron: '7,22,37,52 * * * *' }]);
});

test('scheduled monitor requires authenticated active road-matrix readiness', () => {
  assert.match(smoke.env.PRODUCTION_ROUTING_SERVICE_INTERNAL_TOKEN, /secrets\.PRODUCTION_ROUTING_SERVICE_INTERNAL_TOKEN/);
  assert.match(smoke.env.METRICS_TOKEN, /secrets\.METRICS_TOKEN/);
  assert.equal(smoke.run, 'node scripts/monitor-production-health.mjs');
});

const env = {
  PRODUCTION_BACKEND_URL: 'https://api.example.invalid',
  PRODUCTION_ROUTING_SERVICE_URL: 'https://optimizer.example.invalid',
  PRODUCTION_ROUTING_SERVICE_INTERNAL_TOKEN: 'fixture-routing-header',
  METRICS_TOKEN: 'fixture-monitor-header',
};
const healthy = {
  '/api/health/readiness': () => Response.json({ data: { status: 'ok', dependencies: {} }, error: null }),
  '/health': () => Response.json({ status: 'healthy', matrixMode: 'road_network', releaseSha: 'a'.repeat(40) }),
  '/health/readiness': () => Response.json({ status: 'ready', matrixMode: 'road_network' }),
  '/api/metrics': (headers) => headers.get('x-metrics-token')
    ? new Response('# HELP fleet_metric Example\n# TYPE fleet_metric gauge\nfleet_metric 2\n', {
      headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' },
    })
    : new Response(null, { status: 401 }),
};

function fixture(overrides = {}) {
  const calls = [];
  return { calls, fetcher: async (url, options) => {
    const headers = new Headers(options.headers);
    calls.push({ url, options, headers });
    return (overrides[url.pathname] || healthy[url.pathname])(headers);
  } };
}

test('only authenticated readiness and actual metrics qualify, with credentials scoped to the intended requests', async () => {
  const { calls, fetcher } = fixture();
  const result = await inspectProductionHealth(env, fetcher);
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 5);
  for (const { url, options, headers } of calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal instanceof AbortSignal);
    const routingProbe = url.pathname === '/health/readiness';
    if (routingProbe) assert.equal(url.origin, env.PRODUCTION_ROUTING_SERVICE_URL);
    assert.equal(headers.get('x-routing-service-token'), routingProbe ? env.PRODUCTION_ROUTING_SERVICE_INTERNAL_TOKEN : null);
    if (headers.has('x-metrics-token')) {
      assert.equal(url.href, env.PRODUCTION_BACKEND_URL + '/api/metrics');
      assert.equal(headers.get('x-metrics-token'), env.METRICS_TOKEN);
    }
  }
  const metrics = calls.filter(call => call.url.pathname === '/api/metrics');
  assert.deepEqual(metrics.map(call => call.headers.get('x-metrics-token')), [null, env.METRICS_TOKEN]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-|example\.invalid|fleet_metric/);
});

test('false healthy HTTP responses fail at the appropriate scheduled check', async () => {
  const cases = [
    ['/api/health/readiness', () => new Response('<html>not the backend</html>', { headers: { 'content-type': 'text/html' } }), 'Backend readiness'],
    ['/api/health/readiness', () => Response.json({ status: 'error' }), 'Backend readiness'],
    ['/api/health/readiness', () => Response.json({ status: 'ok', data: { status: 'error' }, error: null }), 'Backend readiness'],
    ['/api/health/readiness', () => Response.json({ data: { status: 'ok' }, error: { code: 'UNAVAILABLE' } }), 'Backend readiness'],
    ['/api/health/readiness', () => Response.json({ status: 'ok' }, { status: 302 }), 'Backend readiness'],
    ['/api/health/readiness', () => Response.json({ status: 'ok', oversize: 'x'.repeat(65_536) }), 'Backend readiness'],
    ['/health', () => Response.json({ status: 'healthy', matrixMode: 'road_network' }), 'Road-network optimizer health'],
    ['/health/readiness', () => Response.json({ status: 'ready', matrixMode: 'estimated' }), 'Authenticated road-network readiness'],
    ['/api/metrics', (headers) => headers.has('x-metrics-token')
      ? Response.redirect('https://unexpected.example.invalid/private-redirect')
      : new Response(null, { status: 403 }), 'Authenticated Prometheus metrics'],
    ['/api/metrics', (headers) => headers.has('x-metrics-token')
      ? new Response('not Prometheus', { headers: { 'content-type': 'text/plain' } })
      : new Response(null, { status: 401 }), 'Authenticated Prometheus metrics'],
  ];
  for (const [path, response, name] of cases) {
    const { calls, fetcher } = fixture({ [path]: response });
    const result = await inspectProductionHealth(env, fetcher);
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks.filter(check => !check.ok).map(check => check.name), [name]);
    assert.ok(calls.every(call => call.url.hostname !== 'unexpected.example.invalid'));
    assert.doesNotMatch(JSON.stringify(result), /unexpected\.example|private-redirect|not the backend/);
  }
});

test('public metrics fail the monitor without sending a credential afterward', async () => {
  const { calls, fetcher } = fixture({
    '/api/metrics': () => new Response('already public'),
  });
  const result = await inspectProductionHealth(env, fetcher);
  assert.equal(result.ok, false);
  assert.equal(result.checks.find(check => check.name === 'Anonymous metrics denial')?.ok, false);
  assert.equal(calls.filter(call => call.url.pathname === '/api/metrics').length, 1);
  assert.ok(calls.every(call => !call.headers.has('x-metrics-token')));
});

test('invalid origins or missing monitor tokens fail before any request', async () => {
  for (const invalid of [
    { PRODUCTION_BACKEND_URL: 'http://api.example.invalid' },
    { PRODUCTION_BACKEND_URL: 'https://name:fixture@api.example.invalid/' },
    { PRODUCTION_ROUTING_SERVICE_URL: 'https://optimizer.example.invalid/path' },
    { PRODUCTION_BACKEND_URL: env.PRODUCTION_ROUTING_SERVICE_URL },
    { METRICS_TOKEN: ' ' },
    { PRODUCTION_ROUTING_SERVICE_INTERNAL_TOKEN: '' },
  ]) {
    const { calls, fetcher } = fixture();
    await assert.rejects(inspectProductionHealth({ ...env, ...invalid }, fetcher), /HTTPS origin|distinct origins|tokens are required/);
    assert.deepEqual(calls, []);
  }
});

test('scheduled product monitor checks the customer callback without receiving provider credentials', () => {
  const step = workflow.jobs.smoke.steps.find((candidate) => candidate.name === 'Verify customer WorkOS configuration');
  assert.ok(step);
  assert.deepEqual(step.env, {
    BACKEND_URL: '${{ vars.PRODUCTION_BACKEND_URL }}',
    FRONTEND_URL: '${{ vars.PRODUCTION_FRONTEND_URL }}',
  });
  assert.equal(step.run, 'node scripts/verify-customer-sign-in-config.mjs');
  assert.equal(step['continue-on-error'], undefined);
  assert.doesNotMatch(smoke.run, /\/api\/auth\/config/);
});

test('scheduled monitor executes the staff origin and release identity check', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.ok(workflow.jobs.smoke.steps.some((step) => step.uses === 'actions/checkout@v4'));
  assert.ok(workflow.jobs.smoke.steps.some((step) => step.uses === 'actions/setup-node@v4' &&
    step.with?.['node-version'] === '24'));
  assert.ok(identity);
  assert.match(identity.env.PRODUCTION_STAFF_FRONTEND_URL, /vars\.PRODUCTION_STAFF_FRONTEND_URL/);
  assert.match(identity.run, /node scripts\/monitor-release-identity\.mjs/);
});
