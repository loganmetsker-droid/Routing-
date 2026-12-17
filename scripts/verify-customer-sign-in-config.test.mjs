import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyCustomerSignInConfig } from './verify-customer-sign-in-config.mjs';

const env = { FRONTEND_URL: 'https://customer.example.test', BACKEND_URL: 'https://api.example.test' };
const redirectUri = `${env.FRONTEND_URL}/auth/callback`;
const configured = {
  enabled: true, configured: true, localLoginAllowed: false, preferredProvider: 'workos',
  workos: { redirectUri, apiKeyConfigured: true, clientIdConfigured: true },
};
const observe = (reply) => verifyCustomerSignInConfig(env, {
  fetchImpl: async (url, init) => {
    assert.equal(url.href, `${env.BACKEND_URL}/api/auth/config`);
    assert.equal(init.method, undefined);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.ok(!new Headers(init.headers).has('authorization'));
    assert.ok(init.signal instanceof AbortSignal);
    return reply();
  },
});

test('accepts both current WorkOS configuration response shapes without following the redirect', async () => {
  for (const body of [{ auth: configured }, { data: { auth: configured }, meta: { requestId: 'fixture' }, error: null }]) {
    assert.deepEqual(await observe(() => Response.json(body)), { ok: true, customerWorkosConfig: 'configured' });
  }
});

test('fails on wrong provider, missing credentials, disabled sign-in or local authentication', async () => {
  for (const body of [{ ...configured, preferredProvider: 'local-config' }, { ...configured, enabled: false },
    { ...configured, configured: false }, { ...configured, workos: { ...configured.workos, clientIdConfigured: false } },
    { ...configured, workos: { ...configured.workos, apiKeyConfigured: false } }]) {
    await assert.rejects(observe(() => Response.json({ auth: body })), /WorkOS must be configured and enabled/);
  }
  await assert.rejects(observe(() => Response.json({ auth: { ...configured, localLoginAllowed: true } })), /local password sign-in must be disabled/);
});

test('fails on wrong callback origin or path without emitting the response value', async () => {
  for (const wrong of ['http://127.0.0.1:5184/auth/callback', 'https://wrong.example.test/auth/callback',
    `${env.FRONTEND_URL}/login`, `${redirectUri}?unknown=not-for-logs`]) {
    await assert.rejects(observe(() => Response.json({ auth: { ...configured, workos: { ...configured.workos, redirectUri: wrong } } })), error => {
      assert.match(error.message, /callback does not match the reviewed customer origin/);
      assert.ok(!error.message.includes(wrong));
      return true;
    });
  }
});

test('rejects non-200, HTML fallback, malformed/oversized JSON, an error envelope and a timeout', async () => {
  for (const [reply, expected] of [
    [() => new Response(null, { status: 302, headers: { Location: 'https://not-for-logs.example.test' } }), /HTTP 302/],
    [() => Response.json({ auth: configured }, { status: 503 }), /HTTP 503/],
    [() => new Response('<html>fallback</html>', { headers: { 'Content-Type': 'text/html' } }), /expected a JSON response/],
    [() => new Response('{bad not-for-logs}', { headers: { 'Content-Type': 'application/json' } }), /invalid, oversized or unreadable/],
    [() => Response.json({ auth: configured, extra: 'x'.repeat(20_000) }), /invalid, oversized or unreadable/],
    [() => Response.json({ data: { auth: configured }, error: { message: 'not-for-logs' } }), /invalid, oversized or unreadable/],
    [() => { throw new Error('not-for-logs'); }, /request failed/],
  ]) {
    await assert.rejects(observe(reply), error => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /not-for-logs/);
      return true;
    });
  }
});

test('non-HTTPS, credentialed and shared origins fail before a request', async () => {
  for (const inputs of [{ ...env, FRONTEND_URL: 'http://customer.example.test' },
    { ...env, BACKEND_URL: 'https://not-for-logs@api.example.test' }, { ...env, FRONTEND_URL: env.BACKEND_URL }]) {
    let called = false;
    await assert.rejects(verifyCustomerSignInConfig(inputs, { fetchImpl: () => { called = true; } }), /HTTPS origin|distinct origins/);
    assert.equal(called, false);
  }
});
