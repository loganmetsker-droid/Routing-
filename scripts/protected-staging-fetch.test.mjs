import assert from 'node:assert/strict';
import test from 'node:test';
import { makeReleaseFetch, assertAnonymousAccessDenied } from './protected-staging-fetch.mjs';

const app = 'https://customer.staging.example.test';
const api = 'https://api.staging.example.test';
const env = {
  TROVAN_RELEASE_TARGET: 'staging',
  TROVAN_STAGING_ACCESS_ORIGINS: `${app},${api}`,
  TROVAN_STAGING_ACCESS_CLIENT_ID: 'fixture-id',
  TROVAN_STAGING_ACCESS_CLIENT_SECRET: 'fixture-secret',
};

test('adds edge credentials only to the requested, independently pinned HTTPS origin', async () => {
  const observed = [];
  const request = makeReleaseFetch([app], env, async (url, init) => {
    observed.push({ url: String(url), init });
    return new Response(null, { status: 200 });
  });
  await request(`${app}/assets/script.js`, { headers: { Authorization: 'Bearer application-fixture' } });
  await request(`${api}/health`);
  await request('https://provider.example.test/callback', {
    headers: { 'CF-Access-Client-Secret': 'caller-override', 'X-Provider-Token': 'provider-fixture' },
  });
  await request(`${app}:8443/api`);
  await request('http://customer.staging.example.test/api');
  for (const [index, { init }] of observed.entries()) {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('CF-Access-Client-Id'), index === 0 ? 'fixture-id' : null);
    assert.equal(headers.get('CF-Access-Client-Secret'), index === 0 ? 'fixture-secret' : null);
    if (index === 0) {
      assert.equal(init.redirect, 'manual');
      assert.equal(headers.get('Authorization'), 'Bearer application-fixture');
    } else if (index === 2) {
      assert.equal(headers.get('X-Provider-Token'), 'provider-fixture');
    }
  }
});

test('rejects credential-bearing destinations and protected redirects without a second request', async () => {
  const observed = [];
  const request = makeReleaseFetch([app], env, async (url, init) => {
    observed.push({ url: String(url), redirect: init.redirect });
    return new Response(null, { status: 302, headers: { Location: 'https://provider.example.test/elsewhere' } });
  });
  const reply = await request(app, { redirect: 'follow' });
  assert.equal(reply.status, 302);
  await assert.rejects(request('https://user:password@customer.staging.example.test/'), /credentials|unsafe/i);
  assert.deepEqual(observed, [{ url: app + '/', redirect: 'manual' }]);
});

test('fails closed before making requests for incomplete or mismatched protected profiles', () => {
  const targets = [app, api];
  for (const config of [
    { ...env, TROVAN_STAGING_ACCESS_CLIENT_SECRET: '' },
    { ...env, TROVAN_STAGING_ACCESS_ORIGINS: app },
    { ...env, TROVAN_STAGING_ACCESS_ORIGINS: `${app},${api}/api` },
    { ...env, TROVAN_STAGING_ACCESS_ORIGINS: `${app},${api}?q=1` },
    { ...env, TROVAN_STAGING_ACCESS_ORIGINS: `${app},${api},${app}` },
    { ...env, TROVAN_RELEASE_TARGET: 'production' },
    { ...env, TROVAN_RELEASE_TARGET: '' },
  ]) {
    assert.throws(() => makeReleaseFetch(targets, config), (error) => !/fixture-secret|fixture-id/.test(error.message));
  }
  assert.throws(() => makeReleaseFetch([`${app}/not-an-origin`, api], env), /origin/i);
});

test('does not send Access credentials in ordinary public probe mode', async () => {
  const request = makeReleaseFetch(['http://127.0.0.1:5011'], {}, async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:5011/');
    assert.equal(new Headers(init?.headers).has('CF-Access-Client-Secret'), false);
    return new Response(null, { status: 200 });
  });
  const response = await request('http://127.0.0.1:5011/', { headers: { 'cf-access-client-secret': 'do-not-forward' } });
  assert.equal(response.status, 200);
});

test('anonymous gate rejects open origins and unrelated redirects without following them', async () => {
  for (const [status, location, denied] of [
    [401, '', true],
    [403, '', true],
    [302, 'https://team.cloudflareaccess.com/cdn-cgi/access/login/customer.staging.example.test', true],
    [302, 'https://identity.example.test/login', false],
    [302, 'https://team.cloudflareaccess.com.attacker.example.test/cdn-cgi/access/login/', false],
    [200, '', false],
  ]) {
    const probe = assertAnonymousAccessDenied(app, async (_url, init) => {
      assert.equal(init.redirect, 'manual');
      assert.equal(new Headers(init.headers).has('CF-Access-Client-Id'), false);
      return new Response(null, { status, headers: location ? { Location: location } : {} });
    });
    if (denied) await probe;
    else await assert.rejects(probe, /anonymous/i);
  }
});
