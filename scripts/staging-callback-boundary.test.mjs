import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { test } from 'node:test';
import callbacks from '../backend/stage-callbacks.cjs';
import { requireStageCallbackInputs, verifyStageCallbackBoundary } from './staging-callback-boundary.mjs';

const { createCallbackRelay, callbackPaths, boundaryHeader } = callbacks;
const origin = 'https://callbacks.stage.invalid';
const host = 'callbacks.stage.invalid';
const config = {
  BACKEND_URL: 'https://api.stage.invalid',
  FRONTEND_URL: 'https://customers.stage.invalid',
  STAFF_FRONTEND_URL: 'https://staff.stage.invalid',
  ROUTING_SERVICE_URL: 'https://optimizer.stage.invalid',
  TROVAN_STAGING_CALLBACK_ORIGIN: origin,
  POSTMARK_BOUNCE_WEBHOOK_URL: origin + callbackPaths.postmark,
};

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return server.address().port;
}

async function localRelay(t, { status = 201, timeoutMs, hang = false } = {}) {
  const observed = [];
  const apiPort = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    observed.push({ body: Buffer.concat(chunks), path: req.url, method: req.method, headers: req.headers });
    if (hang) return;
    res.writeHead(status, { 'Set-Cookie': 'fixture=forbidden', Location: 'https://unused.invalid/', 'X-Private': 'fixture' });
    res.end('not forwarded');
  }));
  const relayPort = await listen(t, createCallbackRelay({ origin, apiPort, timeoutMs }));
  const call = (path, { method = 'POST', headers = {}, body = '{}' } = {}) => new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: relayPort, path, method,
      headers: { Host: host, 'Content-Type': 'application/json', ...headers },
      signal: AbortSignal.timeout(3_000),
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(method === 'POST' ? body : undefined);
  });
  return { observed, call };
}

test('each exact provider POST keeps raw bytes and one credential, and sends back a bare 200', async t => {
  const { observed, call } = await localRelay(t);
  const body = Buffer.from('{ "message": "café",  "example": true }\n');
  const providers = [
    [callbackPaths.workos, 'workos-signature', 'fixture-signature-workos'],
    [callbackPaths.stripe, 'stripe-signature', 'fixture-signature-stripe'],
    [callbackPaths.postmark, 'authorization', 'Basic Zml4dHVyZTpmaXh0dXJl'],
  ];
  for (const [path, name, value] of providers) {
    const response = await call(path, { body, headers: {
      [name]: value, Cookie: 'ignored=1', 'CF-Access-Client-Id': 'ignored-id',
      'CF-Access-Client-Secret': 'ignored-secret', 'X-Forwarded-Host': 'ignored.invalid',
    } });
    assert.equal(response.status, 200);
    assert.equal(response.headers[boundaryHeader], 'upstream');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers.location, undefined);
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.headers['x-private'], undefined);
    assert.equal(response.body.length, 0);
    const hit = observed.at(-1);
    assert.deepEqual(hit.body, body);
    assert.equal(hit.method, 'POST');
    assert.equal(hit.path, path);
    assert.equal(hit.headers[name], value);
    assert.equal(hit.headers['content-length'], String(body.length));
    for (const blocked of ['cookie', 'cf-access-client-id', 'cf-access-client-secret', 'x-forwarded-host']) {
      assert.equal(hit.headers[blocked], undefined, blocked);
    }
  }
  assert.equal(observed.length, 3);
});

test('ordinary app paths, wrong host, methods, formats and oversized bodies never reach the API', async t => {
  const { observed, call } = await localRelay(t);
  const signature = { 'workos-signature': 'fixture-signature' };
  for (const [path, input, status] of [
    ['/api/jobs', { method: 'GET' }, 404],
    [callbackPaths.workos + '?test=1', { headers: signature }, 404],
    [callbackPaths.workos, { headers: { ...signature, Host: 'api.stage.invalid' } }, 404],
    [callbackPaths.postmark, { method: 'GET' }, 405],
    [callbackPaths.workos, {}, 401],
    [callbackPaths.postmark, { headers: { Authorization: 'Bearer fixture' } }, 400],
    [callbackPaths.workos, { headers: { ...signature, 'Content-Type': 'text/plain' } }, 415],
    [callbackPaths.workos, { headers: { ...signature, 'Content-Encoding': 'gzip' } }, 415],
    [callbackPaths.workos, { headers: signature, body: 'x'.repeat(65_537) }, 413],
  ]) {
    const response = await call(path, input);
    assert.equal(response.status, status, path);
    assert.equal(response.headers[boundaryHeader], 'relay');
  }
  assert.equal(observed.length, 0);
});

test('propagates API failures but refuses redirects and bounds an unavailable API', async t => {
  const options = { headers: { 'stripe-signature': 'fixture-signature' } };
  const denied = await localRelay(t, { status: 401 });
  const deniedResult = await denied.call(callbackPaths.stripe, options);
  assert.equal(deniedResult.status, 401);
  assert.equal(deniedResult.headers[boundaryHeader], 'upstream');
  const redirect = await localRelay(t, { status: 302 });
  const redirectResult = await redirect.call(callbackPaths.stripe, options);
  assert.equal(redirectResult.status, 502);
  assert.equal(redirectResult.headers.location, undefined);
  const hanging = await localRelay(t, { hang: true, timeoutMs: 70 });
  assert.equal((await hanging.call(callbackPaths.stripe, options)).status, 502);
});

test('callback config excludes all protected or credential-bearing origins and pins Postmark exactly', () => {
  assert.equal(requireStageCallbackInputs(config), origin);
  for (const update of [
    { TROVAN_STAGING_CALLBACK_ORIGIN: config.BACKEND_URL },
    { TROVAN_STAGING_ACCESS_ORIGINS: origin },
    { TROVAN_STAGING_CALLBACK_ORIGIN: 'https://fixture:secret@callbacks.stage.invalid' },
    { TROVAN_STAGING_CALLBACK_ORIGIN: origin + '/callback' },
    { TROVAN_STAGING_CALLBACK_ORIGIN: 'https://127.0.0.1' },
    { POSTMARK_BOUNCE_WEBHOOK_URL: origin + callbackPaths.postmark + '?fixture=1' },
  ]) assert.throws(() => requireStageCallbackInputs({ ...config, ...update }), /STAGE_CALLBACK_/);
});

test('hosted guard never sends credentials and does not accept an unrelated edge denial or redirect', async () => {
  const statuses = [404, 404, 405, 404, 401, 401, 401];
  async function fake(url, options) {
    assert.equal(new URL(url).origin, origin);
    assert.equal(options.redirect, 'manual');
    assert.ok(!options.headers || Object.keys(options.headers).join() === 'Content-Type');
    return new Response(null, { status: statuses.shift(), headers: { [boundaryHeader]: 'relay', 'cache-control': 'no-store' } });
  }
  assert.equal(await verifyStageCallbackBoundary(origin, fake), 7);
  assert.deepEqual(statuses, []);
  await assert.rejects(verifyStageCallbackBoundary(origin, async () => new Response(null, { status: 404 })), /not proved/);
  await assert.rejects(verifyStageCallbackBoundary(origin, async () => new Response(null, {
    status: 302, headers: { location: 'https://unused.invalid' },
  })), /not proved/);
});

test('release preflights callback config before deploy and probes the public boundary without machine credentials', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const preflight = workflow.indexOf('staging-callback-boundary.mjs --config');
  const renderWrite = workflow.indexOf('render-release-gates.mjs --deploy');
  assert.ok(preflight >= 0 && renderWrite > preflight);
  const check = workflow.slice(workflow.indexOf('- name: Verify the isolated callback boundary'),
    workflow.indexOf('- name: Run strict staging smoke'));
  assert.match(check, /if: inputs.target == 'staging'/);
  assert.match(check, /staging-callback-boundary\.mjs --probe/);
  assert.doesNotMatch(check, /CLIENT_SECRET|CLIENT_ID|STAGING_AUTH_TOKEN/);
});
