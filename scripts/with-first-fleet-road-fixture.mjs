// Only the two images from the reviewed Kansas City fixture may be started.
// Reject a missing socket/artifact; never start Docker, pull, build or retag.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { verifyStageRoadFixture } from './verify-stage-road-fixture.mjs';

export const reviewedRoad = Object.freeze({
  // Final passing run, 2026-11-21 17:13:20 UTC. These are image/config
  // IDs, not interchangeable registry manifest or source-file digests.
  road: 'sha256:9511aa757937f2f478c6e86a5e0ef7eb903f561ad71557561a6158408dbcc5f1',
  optimizer: 'sha256:5322f441f7a1f68baecd84a8bf97fd7763e83f636cf41bcb05bd366d685e9c54',
  extract: '486de5cfad2e0d20a1f5738301b4286db4a84ae7df27753ed324116d839203c6',
});
const ownerLabel = 'com.trovan.first-fleet.fixture';
const hexId = /^[a-f0-9]{64}$/;
const plainEnv = () => Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'SystemRoot'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
export function fixtureFailure(args, error) {
  const command = args[0] === '--host' ? args[2] : args[0];
  const service = command === 'run' && ['road','optimizer'].find(kind => reviewedRoad[kind] === args.at(-1));
  const stderr = String(error.stderr ?? '');
  const reason = error.code === 'ETIMEDOUT' ? 'command timeout'
    : /no space left on device/i.test(stderr) ? 'disk full'
    : /mounts denied|mount denied/i.test(stderr) ? 'mount denied'
    : /cannot allocate memory|resource temporarily unavailable/i.test(stderr) ? 'resource pressure'
    : Number.isInteger(error.status) ? 'exit ' + error.status : 'unavailable';
  return (service ? service + ' ' : '') + command + ': ' + reason;
}

function cli(args, options = {}) {
  try {
    return execFileSync('docker', args, {
      env: plainEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, ...options,
    }).trim();
  } catch (error) { throw Error('Local Docker command failed (' + fixtureFailure(args, error) + ')'); }
}

export function localSocketPath(endpoint) {
  if (!/^unix:\/\/\/[^?#\x00-\x1f]+$/.test(endpoint || '')) throw Error('A local Unix Docker socket is required; remote contexts refused');
  const path = endpoint.slice('unix://'.length);
  try {
    const actual = realpathSync(path);
    if (statSync(actual).isSocket()) return actual;
  } catch { /* Normalize error; no user-specific path or credential. */ }
  throw Error('Local Docker socket unavailable; no image was pulled or started');
}

export function validateReviewedRoadImage(kind, summary) {
  assert.ok(kind === 'road' || kind === 'optimizer');
  const expected = [reviewedRoad[kind], 'linux/amd64'];
  if (kind === 'road') expected.push('staging-road-fixture', reviewedRoad.extract);
  assert.deepEqual(summary.split('|'), expected, 'Wrong local image ID, architecture, or reviewed Kansas City extract');
}

export function roadLaunchArgs(kind, roadContainer, owner) {
  const common = ['run', '--detach', '--rm', '--pull', 'never', '--platform', 'linux/amd64', '--cpus', '0.5',
    '--memory', '512m', '--memory-swap', '512m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--label', ownerLabel + '=' + owner, '--name', 'trovan-road-' + owner + '-' + kind];
  if (kind === 'road') return [...common, '--network', 'none', reviewedRoad.road];
  assert.ok(kind === 'optimizer' && hexId.test(roadContainer), 'Unknown road fixture container');
  return [...common, '--network', 'container:' + roadContainer, '-e', 'ROUTING_SERVICE_ENV=staging',
    '-e', 'ROUTING_SERVICE_INTERNAL_TOKEN', '-e', 'ROUTING_MATRIX_PROVIDER=osrm',
    '-e', 'ROUTING_MATRIX_BASE_URL=http://127.0.0.1:5000', '-e', 'ROUTING_MATRIX_PROVIDER_LABEL=private-kc-osrm-ch',
    '-e', 'ROUTING_MATRIX_ALLOW_FALLBACK=false', '-e', 'ROUTING_MATRIX_PROBE_COORDINATES=39.0997,-94.5786;39.1068,-94.5704',
    reviewedRoad.optimizer];
}

// Explicit candidate mode mounts a snapshot of these source files ONLY. No
// checkout, credentials, user-supplied path, package cache or host socket mounts.
const candidateModules = ['__init__', 'body_limit', 'database', 'internal_auth', 'main', 'matrix', 'models', 'schemas', 'solver'];
function snapshotOptimizer() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'trovan-solver-')));
  try {
    const digest = createHash('sha256');
    for (const name of candidateModules) {
      const file = new URL('../routing-service/app/' + name + '.py', import.meta.url);
      assert.ok(lstatSync(file).isFile(), 'Candidate module must be a regular source file');
      const data = readFileSync(file);
      digest.update(name + ':' + data.length + ':').update(data);
      writeFileSync(join(path, name + '.py'), data, { flag:'wx', mode:0o444 });
    }
    return { path, sha: digest.digest('hex') };
  } catch (error) {
    if (process.env.FLEET_RETAIN_FIXTURES !== '1') rmSync(path, { recursive:true, force:true });
    throw error;
  }
}

// Pass one socket over docker exec's stdio. The only possible destination is
// a fixed loopback port in our network-less container namespace. There is no
// VM interface, published Docker port, tunneling service, or container egress.
export const fixtureSocketCopy = `import os, socket, select, sys
s=socket.create_connection(('127.0.0.1',int(sys.argv[1])),4)
s.settimeout(30)
inputs=[0,s]
while True:
    ready,_,_=select.select(inputs,[],[],35)
    if not ready: break
    if s in ready:
        data=s.recv(65536)
        if not data: break
        sys.stdout.buffer.write(data); sys.stdout.buffer.flush()
    if 0 in ready:
        data=os.read(0,65536)
        if data: s.sendall(data)
        else:
            inputs.remove(0)
            s.shutdown(socket.SHUT_WR)
`;
export async function loopbackStdioBridge(openTransport) {
  const open = new Set();
  const server = createServer({ allowHalfOpen: true }, socket => {
    open.add(socket);
    const child = openTransport();
    socket.setTimeout(45000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    child.once('error', () => socket.destroy());
    child.stdin.on('error', () => socket.destroy());
    child.stdout.on('error', () => socket.destroy());
    child.once('close', () => socket.end());
    socket.pipe(child.stdin); child.stdout.pipe(socket);
    socket.once('close', () => { open.delete(socket); child.stdin.destroy(); child.kill(); });
  });
  server.maxConnections = 16;
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((done, reject) => {
    server.close(error => error ? reject(error) : done()); for (const socket of open) socket.destroy();
  }) };
}

// Both HTTP relays spawn Python inside the CPU-limited optimizer. Wait for
// its own loopback health check first so cold imports don't compete with
// repeated docker exec requests. This is not a substitute for the road tests.
export async function waitForFixtureStartup(inspect, pause = () => new Promise(resolve => setTimeout(resolve, 5000))) {
  const deadline = Date.now() + 300_000;
  for (let attempt = 0; attempt < 60 && Date.now() < deadline; attempt++) {
    const state = inspect();
    if (state === 'running healthy') return;
    assert.ok(['running starting', 'running unhealthy'].includes(state), 'Unexpected local optimizer startup state');
    await pause();
  }
  throw Error('The isolated optimizer never became healthy');
}

export async function withReviewedRoadFixture(callback, {candidateOptimizer = false} = {}) {
  assert.equal(typeof callback, 'function');
  assert.equal(typeof candidateOptimizer, 'boolean');
  if (process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) throw Error('Ambiguous Docker context and host');
  const selected = process.env.DOCKER_HOST || cli(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}', process.env.DOCKER_CONTEXT || cli(['context', 'show'])]);
  const target = ['--host', 'unix://' + localSocketPath(selected)];
  const client = (args, options) => cli([...target, ...args], options);
  for (const kind of ['road', 'optimizer']) {
    const format = '{{.Id}}|{{.Os}}/{{.Architecture}}' + (kind === 'road'
      ? '|{{index .Config.Labels "com.trovan.testing.role"}}|{{index .Config.Labels "com.trovan.osm.extract-sha256"}}' : '');
    let summary;
    try { summary = client(['image', 'inspect', '--format', format, reviewedRoad[kind]]); }
    catch { throw Error('Missing or unreadable reviewed ' + kind + ' image; no pull, build or tag substitution allowed'); }
    validateReviewedRoadImage(kind, summary);
  }
  const owner = randomUUID();
  const token = 'synthetic-local-' + randomBytes(24).toString('hex');
  const owned = [], attempted = [], bridges = [];
  let failure;
  const snapshot = candidateOptimizer ? snapshotOptimizer() : null;
  try {
    for (const kind of ['road', 'optimizer']) {
      const args = roadLaunchArgs(kind, owned[0], owner)
        .filter(arg => arg !== '--rm' || process.env.FLEET_RETAIN_FIXTURES !== '1');
      if (snapshot && kind === 'optimizer') {
        assert.ok(/^trovan-solver-[a-zA-Z0-9]+$/.test(basename(snapshot.path)) && !snapshot.path.includes(','));
        args.splice(-1, 0, '--mount', 'type=bind,src=' + snapshot.path + ',dst=/app/app,readonly',
          '-e', 'PYTHONDONTWRITEBYTECODE=1');
        console.log('Candidate optimizer source snapshot SHA-256: ' + snapshot.sha);
      }
      attempted.push(kind);
      const id = client(args, { env: { ...plainEnv(), ROUTING_SERVICE_INTERNAL_TOKEN: token } });
      assert.ok(hexId.test(id), 'Docker did not return a container ID');
      owned.push(id);
    }
    await waitForFixtureStartup(() => client(['container', 'inspect', '--format',
      '{{.State.Status}} {{.State.Health.Status}}', owned[1]]));
    console.log('Local optimizer healthy; starting independent road checks.');
    for (const port of [5000, 8000]) {
      bridges.push(await loopbackStdioBridge(() => spawn('docker', [...target, 'exec', '-i', owned[1], 'python', '-I', '-u', '-c', fixtureSocketCopy, String(port)],
        { env: plainEnv(), stdio: ['pipe', 'pipe', 'ignore'] })));
    }
    await verifyStageRoadFixture({ LOCAL_OSRM_URL: bridges[0].origin, LOCAL_OPTIMIZER_URL: bridges[1].origin, LOCAL_ROAD_FIXTURE_TOKEN: token }, {staggeredShifts: candidateOptimizer});
    return await callback({ optimizerOrigin: bridges[1].origin, optimizerToken: token });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const failures = [];
    for (const bridge of bridges) { try { await bridge.close(); } catch { failures.push('loopback listener'); } }
    // A CLI timeout can lose a successful 'run' response. Recover only by
    // this invocation's random name AND ownership label; never by a tag.
    for (const kind of attempted.reverse()) {
      const name = 'trovan-road-' + owner + '-' + kind;
      try {
        const id = client(['container', 'ls', '--all', '--no-trunc', '--quiet', '--filter', 'name=^/' + name + '$',
          '--filter', 'label=' + ownerLabel + '=' + owner]);
        if (!id) continue; // --rm already removed this container
        if (!hexId.test(id)) throw Error('Ambiguous resource');
        const label = client(['container', 'inspect', '--format', '{{index .Config.Labels "' + ownerLabel + '"}}', id]);
        if (label !== owner) throw Error('Not owned');
        client(['stop', '--time', '3', id]);
      } catch { failures.push(name); }
    }
    if (snapshot && !failures.length && process.env.FLEET_RETAIN_FIXTURES !== '1') rmSync(snapshot.path, {recursive:true, force:true});
    if (failures.length) throw Error((failure ? 'Fixture failed. ' : '') + 'Inspect these local fixture resources; cleanup did not verify: ' + failures.join(', '), { cause: failure });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await withReviewedRoadFixture(async () => console.log('Reviewed local Kansas City road fixture passed; no customer work was dispatched.')); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
