import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';
import customer from '../workers/customer.mjs';
import website from '../workers/site.mjs';
import { checkCustomerOrigin } from './check-customer-origin.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const app = 'https://app.trytrovan.com';
const stage = 'https://customer-stage.trytrovan.com';
const run = '/driver/route-runs/123e4567-e89b-12d3-a456-426614174000';
const deny = read('frontend/public/_headers').match(/^  Permissions-Policy: (.+)$/m)[1];
const assets = (type = 'text/html; charset=UTF-8', status = 200) => ({
  ASSETS: { fetch: () => new Response('fixture', { status, headers: {
    'Content-Type': type, 'Permissions-Policy': deny, 'X-Frame-Options': 'DENY',
  } }) },
});

test('only successful driver documents allow same-origin geolocation; no other permission changes', async () => {
  assert.match(deny, /geolocation=\(\)/);
  for (const host of [app, stage]) {
    for (const path of [run, run + '/?view=stop', '/driver/route-runs/route-beta-002']) {
      const response = await customer.fetch(new Request(host + path), assets());
      assert.equal(response.headers.get('Permissions-Policy'), deny.replace('geolocation=()', 'geolocation=(self)'));
      assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
      assert.match(response.headers.get('Cache-Control'), /no-store/);
      assert.equal(await response.text(), 'fixture');
    }
  }
  for (const [url, method = 'GET', env = assets()] of [
    ...['/', '/login', '/driver', '/track/token', '/dispatch', '/driver/help', '/driver/route-runs/',
      run + '/details', run + '%2Fother', run + '.js'].map(path => [app + path]),
    ['https://trytrovan.com' + run], ['https://staff-stage.trytrovan.com' + run],
    [app + run, 'POST'], [app + run, 'GET', assets('application/json')], [app + run, 'GET', assets('text/html', 404)],
  ]) {
    const response = await customer.fetch(new Request(url, { method }), env);
    assert.equal(response.headers.get('Permissions-Policy'), deny, url);
  }
});

test('app never accepts sales leads; protected stage keeps its own fail-closed intake', async () => {
  const env = { TROVAN_LEAD_INTAKE_ENV: 'staging' };
  const path = '/api/marketing-leads';
  assert.equal((await customer.fetch(new Request(app + path, { method: 'POST' }), env)).status, 404);
  assert.equal((await customer.fetch(new Request(stage + path + '/health'), {})).status, 404);
  assert.equal((await customer.fetch(new Request(stage + path + '/health'), env)).status, 503);
});

test('website handoff is opt-in, fixed destination and never a callback or query relay', async () => {
  const base = 'https://trytrovan.com';
  assert.match(read('wrangler.toml'), /^CUSTOMER_SIGN_IN_ENABLED = "false"$/m);
  const enabled = { ...assets(), CUSTOMER_SIGN_IN_ENABLED: 'true' };
  for (const host of [base, 'https://www.trytrovan.com']) {
    const request = new Request(host + '/login?next=https://example.invalid&code=synthetic');
    assert.equal((await website.fetch(request, assets())).status, 200);
    const response = await website.fetch(request, enabled);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('Location'), app + '/login#');
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  for (const url of [base + '/auth/callback', base + '/', stage + '/login', app + '/login']) {
    assert.equal((await website.fetch(new Request(url), enabled)).status, 200);
  }
});

test('website and customer manifests have disjoint assets, Workers, hostnames and production bindings', () => {
  const site = read('wrangler.toml');
  const config = read('wrangler.customer.toml');
  const [prod, staging] = config.split('[env.staging]');
  assert.match(site, /^name = "trytrovan"$/m);
  assert.match(site, /^directory = "\.\/website\/dist"$/m);
  assert.doesNotMatch(site, /frontend\/dist|\[env\.staging/);
  assert.deepEqual([...site.matchAll(/^pattern = "(.+)"$/gm)].map(m => m[1]), ['trytrovan.com', 'www.trytrovan.com']);
  assert.match(prod, /^name = "trytrovan-customer"$/m);
  assert.match(prod, /^main = "\.\/workers\/customer\.mjs"$/m);
  assert.doesNotMatch(prod, /LEAD|d1_databases|POSTMARK/);
  for (const [section, origin] of [[prod, app], [staging, stage]]) {
    assert.deepEqual([...section.matchAll(/^pattern = "(.+)"$/gm)].map(m => 'https://' + m[1]), [origin]);
    assert.match(section, /^directory = "\.\/frontend\/dist"$/m);
    assert.match(section, /^run_worker_first = \["\/driver\/route-runs\/\*", "\/api\/marketing-leads\*"\]$/m);
    assert.match(section, /^workers_dev = false$/m);
    assert.match(section, /^preview_urls = false$/m);
  }
});

test('release pins customer and staff before side effects; neither deployment nor rollback defaults to the website', () => {
  const steps = load(read('.github/workflows/release.yml')).jobs.promote.steps;
  const check = steps.findIndex(step => step.run === 'node scripts/check-customer-origin.mjs');
  assert.ok(check >= 0 && check < steps.findIndex(step => step.name === 'Capture current provider versions'));
  assert.equal(steps[check].if, undefined);
  const commands = steps.flatMap(s => (s.run || '').split('\n')).filter(line => /wrangler@\S+ deploy\b/.test(line));
  assert.equal(commands.length, 4);
  for (const line of commands) assert.match(line, / deploy --config wrangler\.(customer|staff)\.toml( --env staging)?$/);
  assert.equal(commands.filter(line => line.includes('wrangler.customer.toml')).length, 2);
  for (const [target, origin] of [['production', app], ['staging', stage]]) {
    const env = { RELEASE_TARGET: target, FRONTEND_URL: origin, STAFF_FRONTEND_URL: 'https://staff.example.test' };
    checkCustomerOrigin(env);
    for (const bad of ['https://trytrovan.com', 'https://www.trytrovan.com', origin + '/path', origin === stage ? app : stage]) {
      assert.throws(() => checkCustomerOrigin({ ...env, FRONTEND_URL: bad }));
    }
    assert.throws(() => checkCustomerOrigin({ ...env, STAFF_FRONTEND_URL: origin }));
  }
  assert.throws(() => checkCustomerOrigin({ RELEASE_TARGET: 'other' }));
});
