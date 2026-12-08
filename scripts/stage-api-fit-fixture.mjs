import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createSocket } from 'node:dgram';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const apiOrigin = 'http://127.0.0.1:3000';
const connectorOrigin = 'http://127.0.0.1:20241';
const edgeAliases = new Map([
  ['trovan-sizing-edge-one.invalid', [2, 3]],
  ['trovan-sizing-edge-two.invalid', [4, 5]],
]);
const edgeNames = new Set(['_v2-origintunneld._tcp.argotunnel.com', '_origintunneld._tcp.argotunnel.com']);

function dnsName(name) {
  return Buffer.concat([...name.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0])]);
}

// An isolated integration fixture: allow discovery only to a closed local
// port, never send even the fabricated enrollment token to a real edge.
export function sizingDnsAnswer(query) {
  if (query.length < 17 || query.readUInt16BE(4) !== 1 || query.readUInt16BE(2) & 0xf800) return null;
  const parts = [];
  let position = 12;
  while (position < query.length && query[position] > 0) {
    const size = query[position++];
    if (size > 63 || position + size >= query.length) return null;
    parts.push(query.toString('ascii', position, position + size).toLowerCase());
    position += size;
  }
  if (position + 5 > query.length) return null;
  const type = query.readUInt16BE(position + 1);
  const name = parts.join('.');
  const records = [];
  if (type === 33 && edgeNames.has(name)) {
    for (const alias of edgeAliases.keys()) {
      records.push(Buffer.concat([Buffer.from([0, 0, 0, 0, 30, 164]), dnsName(alias)]));
    }
  } else if (type === 1 && edgeAliases.has(name)) {
    for (const suffix of edgeAliases.get(name)) records.push(Buffer.from([127, 0, 0, suffix]));
  }
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(records.length || edgeAliases.has(name) ? 0x8180 : 0x8183, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(records.length, 6);
  const answers = records.map(record => {
    const prefix = Buffer.from([0xc0, 0x0c, 0, type, 0, 1, 0, 0, 0, 5, 0, record.length]);
    return Buffer.concat([prefix, record]);
  });
  return Buffer.concat([header, query.subarray(12, position + 5), ...answers]);
}

function startDnsFixture() {
  const socket = createSocket('udp4');
  socket.on('message', (query, peer) => {
    const answer = sizingDnsAnswer(query);
    if (answer) socket.send(answer, peer.port, peer.address);
  });
  socket.bind(53, '0.0.0.0', () => console.log('Isolated closed-edge DNS fixture listening'));
}

function syntheticToken() {
  return Buffer.from(JSON.stringify({
    a: '0'.repeat(32), s: Buffer.alloc(32, 1).toString('base64'), t: '12345678-1234-4123-8123-123456789abc',
  })).toString('base64');
}

function runApiAndConnector() {
  const api = spawn(process.execPath, ['dist/backend/src/main.js'], { stdio: 'inherit' });
  const connector = spawn('/fixture/cloudflared', [
    'tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:20241', '--protocol', 'http2', 'run',
  ], { stdio: 'inherit', env: { HOME: '/tmp', TUNNEL_TOKEN: syntheticToken(), GODEBUG: 'netdns=go' } });
  let shuttingDown = false;
  const end = (status) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = status;
    for (const process of [api, connector]) process.kill('SIGTERM');
  };
  for (const child of [api, connector]) {
    child.once('error', () => end(1));
    child.once('exit', () => end(1));
  }
  process.once('SIGTERM', () => end(0));
  process.once('SIGINT', () => end(0));
}

async function request(origin, path, expected, headers = {}) {
  const response = await fetch(origin + path, {
    headers, redirect: 'error', signal: AbortSignal.timeout(4_000),
  });
  assert.equal(response.status, expected, path + ' status');
  const result = await response.text();
  return /application\/json/i.test(response.headers.get('content-type') || '') ? JSON.parse(result) : result;
}

async function waitForCheck(check, description) {
  const end = Date.now() + 20_000;
  let cause;
  while (Date.now() < end) {
    try { return await check(); } catch (error) { cause = error; await wait(200); }
  }
  throw new Error(description + ' did not become ready inside the local fixture window: ' + cause?.message);
}

export function verifyOfflineConnector(readyPayload, metrics) {
  const readiness = typeof readyPayload === 'string' ? JSON.parse(readyPayload) : readyPayload;
  assert.equal(readiness.status, 503, 'Connector must remain unready');
  assert.equal(readiness.readyConnections, 0, 'Connector must have no registered edge connections');
  assert.match(metrics, /^go_goroutines[ \t]+[1-9]\d*$/m, 'Connector process must be running');
  const requests = metrics.match(/^cloudflared_tunnel_total_requests(?:\{[^\n]*\})?[ \t]+[^\n]+$/gm);
  assert.ok(requests?.every(sample => /[ \t]0(?:\.0+)?$/.test(sample)), 'Connector must not forward requests');
}

function localRedisFixtureUrl() {
  return 'redis://:synthetic-api-fit-queue-only@fit-redis:6379';
}

async function checkConnector() {
  const [readiness, metrics] = await Promise.all([
    request(connectorOrigin, '/ready', 503),
    request(connectorOrigin, '/metrics', 200),
  ]);
  verifyOfflineConnector(readiness, metrics);
}

async function probeBootstrap() {
  const health = await waitForCheck(() => request(apiOrigin, '/health', 200), 'Bootstrap');
  assert.deepEqual(health, { status: 'ok', phase: 'bootstrap' });
  await request(apiOrigin, '/api/health/readiness', 503);
  await request(apiOrigin, '/api/auth/config', 404);
  await assert.rejects(
    fetch(connectorOrigin + '/metrics', { signal: AbortSignal.timeout(1_000) }),
    error => error.cause?.code === 'ECONNREFUSED',
  );
  await assert.rejects(
    fetch('http://127.0.0.1:20242/health', { signal: AbortSignal.timeout(1_000) }),
    error => error.cause?.code === 'ECONNREFUSED',
  );
  console.log('Bootstrap answered private health; API routes, connector and callback listener are absent.');
}

function fixtureCallback(path, { method = 'POST', headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const client = httpRequest({
      host: '127.0.0.1', port: 20242, method, path,
      headers: { Host: 'callbacks.stage.invalid', 'Content-Type': 'application/json', ...headers },
      signal: AbortSignal.timeout(5_000),
    }, response => {
      response.resume();
      resolve([response.statusCode, response.headers['x-trovan-staging-callback']]);
    });
    client.once('error', reject);
    client.end(method === 'POST' ? body : undefined);
  });
}

async function probeCallbacks() {
  assert.deepEqual(await fixtureCallback('/api/jobs', { method: 'GET' }), [404, 'relay']);
  const workos = '/api/auth/workos/webhook';
  const stripe = '/api/subscriptions/webhook';
  const postmark = '/api/marketing-leads/postmark/bounces';
  assert.deepEqual(await fixtureCallback(postmark, { method: 'GET' }), [405, 'relay']);
  for (const allowed of [workos, stripe, postmark]) {
    assert.deepEqual(await fixtureCallback(allowed), [401, 'relay']);
  }
  const issuedAt = String(Date.now());
  assert.deepEqual(await fixtureCallback(workos, {
    headers: { 'WorkOS-Signature': 't=' + issuedAt + ',v1=' + '0'.repeat(64) },
  }), [401, 'upstream']);
  assert.deepEqual(await fixtureCallback(stripe, {
    headers: { 'Stripe-Signature': 't=' + Math.floor(Date.now() / 1000) + ',v1=' + '0'.repeat(64) },
  }), [400, 'upstream']);
  assert.deepEqual(await fixtureCallback(postmark, {
    headers: { Authorization: 'Basic ' + Buffer.from('synthetic:wrong').toString('base64') },
    body: JSON.stringify({
      RecordType: 'Bounce', ID: 100, Type: 'SoftBounce', TypeCode: 409, Name: 'Fixture',
      MessageID: 'fixture-message', MessageStream: 'outbound', Email: 'address@example.test',
      BouncedAt: new Date().toISOString(), Inactive: false,
    }),
  }), [401, 'upstream']);
  // A valid synthetic WorkOS event of an ignored type exercises exact-byte
  // verification without touching the unmigrated database.
  const body = '{ "id": "fixture-callback", "event": "organization.created", "created_at": "' + new Date().toISOString() + '" }\n';
  const signature = createHmac('sha256', 'fixture-workos-callback-only').update(issuedAt + '.').update(body).digest('hex');
  assert.deepEqual(await fixtureCallback(workos, {
    headers: { 'WorkOS-Signature': 't=' + issuedAt + ',v1=' + signature }, body,
  }), [200, 'upstream']);
  console.log('Packaged callback boundary passed: denied other routes, no credentials, and invalid credentials; valid synthetic WorkOS callback accepted.');
}

async function probe() {
  await Promise.all([
    waitForCheck(() => request(apiOrigin, '/health', 200), 'Backend'),
    waitForCheck(checkConnector, 'Offline connector checks'),
  ]);
  const config = await request(apiOrigin, '/api/auth/config', 200);
  const auth = (config.data ?? config).auth;
  assert.equal(auth.preferredProvider, 'workos');
  assert.equal(auth.localLoginAllowed, false);
  const runtimeResponse = await request(apiOrigin, '/api/health/runtime', 200);
  const runtime = runtimeResponse.data ?? runtimeResponse;
  assert.equal(runtime.queue.status, 'ok');
  assert.equal(runtime.worker.status, 'ok');
  const readinessResponse = await request(apiOrigin, '/api/health/readiness', 503);
  const readiness = readinessResponse.data ?? readinessResponse;
  for (const dependency of ['database', 'redis', 'routingService']) {
    assert.equal(readiness.dependencies[dependency].status, 'up', dependency + ' actual local readiness');
  }
  for (const dependency of ['workos', 'postmark', 'storage']) {
    const entry = readiness.dependencies[dependency];
    assert.equal(entry?.required, true, dependency + ' remains required');
    assert.ok(['down', 'missing'].includes(entry?.status),
      dependency + ' must fail closed without a provider connection');
  }

  const require = createRequire('/app/backend/package.json');
  const Queue = require('bull');
  const queue = new Queue('jobs', localRedisFixtureUrl());
  const started = performance.now();
  let timer;
  try {
    const job = await queue.add('process-job', { jobId: 'synthetic-sizing-job' }, { jobId: 'synthetic-sizing-job', attempts: 1 });
    const completed = Promise.race([
      job.finished(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Fixture queue job timed out')), 15_000); }),
    ]);
    const batch = async () => {
      for (let i = 0; i < 10; i++) await request(apiOrigin, i % 2 ? '/health' : '/api/health/runtime', 200);
    };
    const [result] = await Promise.all([completed, ...Array.from({ length: 6 }, batch)]);
    assert.equal(result.success, true);
    assert.equal(result.jobId, 'synthetic-sizing-job');
    const persistedJob = await queue.getJob(job.id);
    assert.equal(await persistedJob?.getState(), 'completed');
    assert.equal(Number(persistedJob.progress()), 100);
  } finally {
    clearTimeout(timer);
    await queue.close();
  }
  await checkConnector();
  console.log(JSON.stringify({
    ok: true, scope: 'local API and queue with disconnected/retrying connector',
    requests: 60, completedSyntheticQueueJobs: 1, exerciseElapsedMs: Math.round(performance.now() - started),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.argv[2];
    if (mode === 'dns') startDnsFixture();
    else if (mode === 'token') console.log(syntheticToken());
    else if (mode === 'supervise') runApiAndConnector();
    else if (mode === 'probe-bootstrap') await probeBootstrap();
    else if (mode === 'probe-callbacks') await probeCallbacks();
    else if (mode === 'probe') {
      const deadline = setTimeout(() => { console.error('API sizing probe exceeded its deadline'); process.exit(1); }, 45_000);
      try { await probe(); } finally { clearTimeout(deadline); }
    }
    else throw new Error('Explicit local fixture mode required');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'API sizing fixture failed');
    process.exitCode = 1;
  }
}
