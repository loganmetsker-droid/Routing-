import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as unixServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { fixtureSocketCopy, localSocketPath, loopbackStdioBridge, roadLaunchArgs, reviewedRoad, validateReviewedRoadImage } from './with-first-fleet-road-fixture.mjs';

test('Docker launch diagnostics identify the failing service without leaking arguments or stderr', async () => {
  const { fixtureFailure } = await import('./with-first-fleet-road-fixture.mjs');
  const args = ['--host', 'unix:///private', 'run', '--env', 'secret', reviewedRoad.optimizer];
  assert.equal(fixtureFailure(args, { code:'ETIMEDOUT', stderr:'secret' }), 'optimizer run: command timeout');
  assert.equal(fixtureFailure(args, { status:125, stderr:'mounts denied: secret' }), 'optimizer run: mount denied');
  assert.equal(fixtureFailure([...args.slice(0, -1), reviewedRoad.road], { status:125, stderr:'secret' }),
    'road run: exit 125');
});

test('cold optimizer readiness precedes relay traffic and never accepts an unhealthy or exited fixture', async () => {
  const { waitForFixtureStartup } = await import('./with-first-fleet-road-fixture.mjs');
  const samples = ['running starting', 'running unhealthy', 'running healthy'];
  let ticks = 0;
  const advance = async () => { ticks++; };
  await waitForFixtureStartup(() => samples.shift(), advance);
  assert.equal(ticks, 2);
  assert.equal(samples.length, 0);
  for (const status of ['exited unhealthy', 'dead healthy', 'running unknown', '']) {
    await assert.rejects(waitForFixtureStartup(() => status, advance), /startup state/);
  }
  assert.equal(ticks, 2);
  await assert.rejects(waitForFixtureStartup(() => 'running unhealthy', advance), /never became healthy/);
  assert.ok(ticks > 2 && ticks < 100);
});

test('only the reviewed image/config IDs, Linux platform, role and extract digest qualify', () => {
  const correct = [reviewedRoad.road, 'linux/amd64', 'staging-road-fixture', reviewedRoad.extract];
  validateReviewedRoadImage('road', correct.join('|'));
  validateReviewedRoadImage('optimizer', [reviewedRoad.optimizer, 'linux/amd64'].join('|'));
  for (const [field, changed] of [[0, reviewedRoad.optimizer], [1, 'linux/arm64'], [2, 'other'], [3, '0'.repeat(64)]]) {
    const invalid = correct.slice(); invalid[field] = changed;
    assert.throws(() => validateReviewedRoadImage('road', invalid.join('|')));
  }
  assert.throws(() => validateReviewedRoadImage('optimizer', 'trovan-optimizer-sizing:20261121|linux/amd64'));
});

test('each service runs only its immutable image; the pair has no NIC, external ports, pulls or mounted data', () => {
  const id = '1'.repeat(64); const owner = 'synthetic-run';
  const road = roadLaunchArgs('road', undefined, owner);
  const solver = roadLaunchArgs('optimizer', id, owner);
  for (const [args, exactImage] of [[road, reviewedRoad.road], [solver, reviewedRoad.optimizer]]) {
    assert.equal(args.at(-1), exactImage);
    assert.equal(args[args.indexOf('--pull') + 1], 'never');
    assert.ok(args.includes('no-new-privileges') && args.includes('--rm'));
    assert.ok(args.includes('com.trovan.first-fleet.fixture=' + owner));
    assert.ok(args.every(arg => !['--publish', '-p', '--volume', '-v', '--mount', '--privileged'].includes(arg)));
  }
  assert.equal(road[road.indexOf('--network') + 1], 'none');
  assert.equal(solver[solver.indexOf('--network') + 1], 'container:' + id);
  assert.ok(solver.includes('ROUTING_MATRIX_ALLOW_FALLBACK=false'));
  assert.ok(solver.includes('ROUTING_MATRIX_BASE_URL=http://127.0.0.1:5000'));
  assert.throws(() => roadLaunchArgs('optimizer', 'foreign-container', owner));
});

test('remote or nonexistent sockets refuse before Docker can be invoked; no callback or estimated success', () => {
  for (const endpoint of ['tcp://192.0.2.1:2375', 'ssh://other.invalid', 'unix://relative', 'unix:///dev/null', 'unix:///dev/null?proxy=1']) {
    assert.throws(() => localSocketPath(endpoint));
  }
  const path = fileURLToPath(new URL('./with-first-fleet-road-fixture.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [path], {
    env: { PATH: '/nonexistent-path-to-docker', DOCKER_HOST: 'unix:///nonexistent-trovan-fixture/run/docker.sock' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Local Docker socket unavailable; no image was pulled or started/);
});

test('after an ambiguous second startup only exact, still-owned containers can be stopped', async () => {
  // Fail before the HTTP/optimizer stage. This tests cleanup, not routing.
  const dir = mkdtempSync(join(tmpdir(), 'trovan-road-owner-'));
  const log = join(dir, 'calls.jsonl'), sock = join(dir, 'fixture.sock');
  const endpoint = unixServer(); endpoint.listen(sock); await once(endpoint, 'listening');
  try {
    const first = '1'.repeat(64), second = '2'.repeat(64);
    writeFileSync(join(dir, 'docker'), `#!${process.execPath}
const {appendFileSync,readFileSync}=require('node:fs');
const args=process.argv.slice(4), log=${JSON.stringify(log)}, pins=${JSON.stringify(reviewedRoad)};
appendFileSync(log, JSON.stringify(args)+'\\n');
const calls=readFileSync(log,'utf8').trim().split('\\n').map(v=>JSON.parse(v)), runs=calls.filter(a=>a[0]==='run');
const last=args.at(-1), first=${JSON.stringify(first)}, second=${JSON.stringify(second)};
if (args[0]==='image' && args[1]==='inspect') {
  if (last===pins.road) console.log(pins.road+'|linux/amd64|staging-road-fixture|'+pins.extract);
  else if(last===pins.optimizer) console.log(pins.optimizer+'|linux/amd64'); else process.exit(3);
} else if(args[0]==='run' && last===pins.road) console.log(first);
else if(args[0]==='run' && last===pins.optimizer) process.exit(1);
else if(args[0]==='container' && args[1]==='ls') console.log(args.some(x=>x.endsWith('-optimizer$'))?second:first);
else if(args[0]==='container' && args[1]==='inspect') console.log(last===second?'not-owned':runs[0][runs[0].indexOf('--label')+1].split('=')[1]);
else if(args[0]!=='stop') process.exit(4);
`, { mode: 0o700 });
    const program = fileURLToPath(new URL('./with-first-fleet-road-fixture.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [program], { env: { PATH: dir + delimiter + process.env.PATH,
      HOME: dir, DOCKER_HOST: 'unix://' + sock }, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    assert.match(result.stderr, /cleanup did not verify/);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.filter(call => call[0] === 'stop'), [['stop', '--time', '3', first]]);
    assert.equal(calls.filter(call => call[0] === 'run').length, 2);
    assert.ok(calls.every(call => !['pull', 'build', 'exec', 'start', 'network', 'volume', 'restart'].includes(call[0])));
  } finally {
    await new Promise(done => endpoint.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the actual stdio relay transmits HTTP headers and binary payload across a loopback-only socket', async () => {
  // Transport test only. Do not supply this HTTP fixture to a route-day or
  // count it as an OSRM solve. Real preflight uses the pinned Docker images.
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/transport-test' || req.headers.authorization !== 'Bearer synthetic') {
      res.writeHead(403).end(); return;
    }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', Connection: 'close' }).end(Buffer.concat(chunks));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  let bridge;
  try {
    bridge = await loopbackStdioBridge(() => spawn('python3', ['-I', '-u', '-c', fixtureSocketCopy, String(upstream.address().port)],
      { stdio: ['pipe', 'pipe', 'ignore'] }));
    const bytes = Buffer.alloc(150000, 0xd1);
    const response = await fetch(bridge.origin + '/transport-test', { method: 'POST', body: bytes,
      headers: { authorization: 'Bearer synthetic' }, redirect: 'error', signal: AbortSignal.timeout(8000) });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  } finally {
    if (bridge) await bridge.close();
    await new Promise(done => upstream.close(done));
  }
});
