// Test infrastructure only. Always create the database ourselves; never accept an existing DB/API target.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as portServer } from 'node:net';
import { createServer } from 'node:http';
import { localSocketPath, withReviewedRoadFixture } from './with-first-fleet-road-fixture.mjs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const loopback = '127.0.0.1';
const newSecret = () => randomBytes(24).toString('hex');
const ownerEmail = 'dispatcher@first-fleet.example.test';
const pgCommand = name => process.env.FLEET_PG_BIN ? join(process.env.FLEET_PG_BIN, name) : name;

// The last lines of a Vitest failure are commonly just an ANSI source frame.
// Classify the full failure locally; never forward a request, DSN or auth value.
export function postgresTestFailure(result) {
  if (result.error?.code === 'ETIMEDOUT') return 'suite process timeout';
  const output = [result.stderr, result.stdout].join('\n').replace(/\u001b\[[0-9;]*m/g, '');
  if (/ENOSPC|no space left on device/i.test(output)) return 'disk full';
  if (/ECONNREFUSED/.test(output)) return 'connection refused';
  if (/Hook timed out/i.test(output)) return 'test hook timeout';
  if (/Test timed out/i.test(output)) return 'test case timeout';
  if (/AssertionError/.test(output)) return 'assertion failure';
  return 'unclassified test failure';
}

export function stopRetainedPostgis(docker, id) {
  assert.match(id, /^[a-f0-9]{64}$/, 'Expected the owned container ID');
  // Emulated PostGIS can take longer than Docker's default grace period
  // to flush its final checkpoint. Stay below the 60s command deadline.
  assert.equal(docker(['stop', '--timeout', '45', id]), id);
  assert.equal(docker(['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', id]),
    'false 0', 'PostGIS clean shutdown was not confirmed');
}

async function unusedPort() {
  const server = portServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, loopback, ok));
  const { port } = server.address();
  await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
  return port;
}
async function until(check, label, ms = 35000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(200);
  }
  throw new Error('Timed out waiting for ' + label);
}
const running = child => child.exitCode === null && child.signalCode === null;
async function stop(child) {
  if (!child || !running(child)) return;
  child.kill('SIGTERM');
  try { await until(() => !running(child), 'owned child process shutdown', 5000); }
  catch { child.kill('SIGKILL'); await until(() => !running(child), 'owned child termination', 3000); }
}

/** callback receives only loopback origins, ephemeral credentials and a readback helper.
 *  Prerequisites: built backend, JS dependencies, Postgres with PostGIS, Redis, local browser.
 *  Any supplied host/DB/env in the parent is ignored, not inherited by the product. */
export async function withFirstFleetLocalStack(callback, { reviewedRoad = false, candidateOptimizer = false } = {}) {
  assert.equal(typeof reviewedRoad, 'boolean');
  assert.equal(typeof candidateOptimizer, 'boolean');
  assert.ok(!candidateOptimizer || reviewedRoad, 'Candidate optimizer requires the reviewed local road graph');
  if (reviewedRoad) return withReviewedRoadFixture(road => runIsolated(callback, road), {candidateOptimizer});
  return runIsolated(callback);
}

export async function withFirstOwnerDatabase(callback) {
  const { requireFirstOwnerFixture, runFirstOwnerFixture } = await import('./first-owner-fixture.mjs');
  requireFirstOwnerFixture();
  return runIsolated(callback, undefined, runFirstOwnerFixture);
}

async function runIsolated(callback, road, enrollFixture) {
  const main = join(root, 'backend/dist/backend/src/main.js');
  assert.ok(existsSync(main), 'Build the backend before starting the rehearsal');
  for (const dir of [root, join(root, 'frontend'), join(root, 'backend')]) {
    for (const file of ['.env', '.env.local', '.env.test', '.env.test.local', '.env.development', '.env.development.local']) {
      assert.ok(!existsSync(join(dir, file)), 'Use an isolated worktree without environment files');
    }
  }
  const scratch = mkdtempSync(join(tmpdir(), 'trovan-first-fleet-'));
  const pgData = join(scratch, 'pgdata'), work = join(scratch, 'work');
  mkdirSync(work, { mode: 0o700 });
  // Use a short private socket directory on macOS (Unix-domain paths have a 104-byte limit).
  const socketDir = mkdtempSync('/tmp/trovan-fleet-socket-');
  const ports = new Set();
  while (ports.size < 5) ports.add(await unusedPort());
  const [pgPort, redisPort, apiPort, webPort, offlinePort] = ports;
  const dbName = 'trovan6_audit_fleet_' + randomBytes(5).toString('hex');
  const pw = newSecret(), redisPw = newSecret(), password = newSecret();
  const api = 'http://' + loopback + ':' + apiPort, web = 'http://' + loopback + ':' + webPort;
  const clean = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: 'C', LC_ALL: 'C' };
  const runtime = { ...clean, NODE_ENV: 'test', DATABASE_URL: 'postgresql://postgres:' + pw + '@' + loopback + ':' + pgPort + '/' + dbName,
    DATABASE_HOST: loopback, DATABASE_USER: 'postgres', DATABASE_PASSWORD: pw, DATABASE_PORT: String(pgPort), DATABASE_NAME: dbName,
    REDIS_URL: 'redis://:' + redisPw + '@' + loopback + ':' + redisPort, AUTH_PROVIDER: 'local-config',
    AUTH_SESSION_ENFORCEMENT: 'true', ALLOW_LOCAL_AUTH: 'true', JWT_SECRET: newSecret(), ENABLE_SCHEDULER: '0',
    GRAPHQL_ENABLED: 'false', QUEUE_REQUIRED: 'true', STORAGE_MODE: 'local', GEOCODING_PROVIDER: 'disabled',
    ROUTING_SERVICE_URL: road?.optimizerOrigin ?? 'http://' + loopback + ':' + offlinePort,
    ROUTING_SERVICE_INTERNAL_TOKEN: road?.optimizerToken ?? newSecret(),
    SELF_SERVE_BILLING_ENABLED: 'false', AUTH_ADMIN_EMAIL: ownerEmail, AUTH_ADMIN_PASSWORD: password,
    AUTH_ADMIN_ROLE: 'OWNER', AUTH_ADMIN_ROLES: 'OWNER,ADMIN,DISPATCHER', CORS_ORIGINS: web, FRONTEND_URL: web,
    HOST: loopback, PORT: String(apiPort), SWAGGER_ENABLED: 'false' };
  const pgEnv = { ...clean, PGHOST: loopback, PGPORT: String(pgPort), PGUSER: 'postgres', PGPASSWORD: pw };
  function run(bin, args, env = clean, input, cwd = work) {
    const result = spawnSync(bin, args, { cwd, env, encoding: 'utf8', input, timeout: 60000, maxBuffer: 5e6 });
    if (result.error || result.status !== 0) {
      if (args[0] === join(root, 'node_modules/vitest/vitest.mjs')) {
        throw new Error('Local PostgreSQL suite: ' + postgresTestFailure(result));
      }
      // Never echo a command line, DSN or secrets. The relevant nonsecret database error is useful.
      const reason = String(result.error?.code || result.stderr || 'nonzero exit').replaceAll(pw, '[redacted]')
        .replaceAll(redisPw, '[redacted]').replaceAll(password, '[redacted]').slice(-450);
      throw new Error(basename(bin) + ' (' + result.status + '): ' + reason);
    }
    return result.stdout.trim();
  }
  const children = [];
  let pgStartAttempted = false;
  let retainedPg, docker, dockerHost;
  function start(bin, args, env, label, cwd = work) {
    const fd = openSync(join(scratch, label + '.log'), 'w', 0o600);
    try {
      const child = spawn(bin, args, { cwd, env, stdio: ['ignore', fd, fd] });
      child.on('error', () => {}); children.push(child); return child;
    } finally { closeSync(fd); }
  }
  const checkDb = sql => run(pgCommand('psql'), ['-XAt', '-v', 'ON_ERROR_STOP=1', '-d', dbName], pgEnv, sql);
  // The road exercise follows a fixed 2030 CSV. Use a shared test epoch
  // across local role changes, never a runtime clock option in the product.
  const epoch = Date.now();
  async function startApi(extra = {}) {
    const args = road ? ['--require', join(root,'scripts/fixtures/first-fleet-route-clock.cjs'),main] : [main];
    const child = start(process.execPath, args, { ...runtime, ...extra,
      ...(road ? {FLEET_LOCAL_TEST_EPOCH: String(epoch)} : {}) }, 'api');
    await until(async () => {
      assert.ok(running(child), 'Owned API exited before startup');
      try { const r = await fetch(api + '/api/auth/config', { redirect: 'error', signal: AbortSignal.timeout(1000) });
        return r.ok && (await r.json()).data?.auth?.localLoginAllowed === true;
      } catch { return false; }
    }, 'real local authentication config');
    return child;
  }
  let offline, primaryFailure;
  try {
    if (!road && !enrollFixture) {
      offline = createServer((_req, res) => { res.writeHead(503); res.end('Local optimizer deliberately unavailable'); });
      await new Promise((ok, fail) => offline.once('error', fail).listen(offlinePort, loopback, ok));
    }
    const pwFile = join(scratch, 'pg-init-password');
    writeFileSync(pwFile, pw + '\n', { mode: 0o600 });
    if (process.env.FLEET_RETAIN_POSTGIS === '1') {
      assert.equal(process.env.FLEET_RETAIN_FIXTURES, '1');
      dockerHost = 'unix://' + localSocketPath(process.env.DOCKER_HOST);
      docker = args => run('docker', ['--host', dockerHost, ...args]);
      const image = 'sha256:3f4a5d48e0be9580ed70ed618cd039ce57bbb2dd113053d3836e28513f1f87cd';
      retainedPg = docker(['run', '--detach', '--pull=never', '--platform=linux/amd64', '--name', dbName,
        '--publish', '127.0.0.1:' + pgPort + ':5432', '--mount', 'type=bind,src=' + pwFile + ',dst=/run/pgpw,readonly',
        '--env', 'POSTGRES_PASSWORD_FILE=/run/pgpw', image]);
      assert.match(retainedPg, /^[a-f0-9]{64}$/);
      await until(() => spawnSync(pgCommand('psql'), ['-XAt', '-d', 'postgres', '-c', 'SELECT 1'],
        // On Apple Silicon the pinned amd64 image initializes two PostGIS
        // databases under emulation before accepting any TCP connections.
        { env: pgEnv, timeout: 1500, encoding: 'utf8' }).stdout?.trim() === '1', 'isolated PostGIS', 300_000);
    } else {
      run(pgCommand('initdb'), [...(process.env.FLEET_RETAIN_FIXTURES === '1' ? ['--no-clean'] : []),
        '-D', pgData, '-U', 'postgres', '--locale=C', '--encoding=UTF8',
        '--auth-local=trust', '--auth-host=scram-sha-256', '--pwfile=' + pwFile]);
      pgStartAttempted = true;
      run(pgCommand('pg_ctl'), ['-D', pgData, '-l', join(scratch, 'pg.log'), '-o',
        '-h 127.0.0.1 -p ' + pgPort + ' -k ' + socketDir, '-w', 'start']);
    }
    run(pgCommand('createdb'), [dbName], pgEnv);
    assert.equal(checkDb("SELECT current_database() || ':' || count(*) FROM pg_tables WHERE schemaname='public';"), dbName + ':0');
    const migrationCli = join(root, 'node_modules/typeorm/cli.js');
    run(process.execPath, [migrationCli, 'migration:run', '-d', join(dirname(main), 'data-source.js')], runtime);
    assert.match(checkDb('SELECT postgis_lib_version()'), /^3\./);
    console.log('Local empty database migrated; PostGIS verified.');
    if (enrollFixture) {
      return await callback({
        checkDb,
        enrollSyntheticFirstOwner: options => enrollFixture({ port: pgPort, database: dbName, password: pw }, options),
      });
    }
    const redisConfig = join(scratch, 'redis.conf');
    writeFileSync(redisConfig, ['bind 127.0.0.1', 'port ' + redisPort, 'protected-mode yes', 'requirepass ' + redisPw,
      'save ""', 'appendonly no', 'dir "' + work + '"'].join('\n'), { mode: 0o600 });
    const redis = start('redis-server', [redisConfig], clean, 'redis');
    await until(() => running(redis) && spawnSync('redis-cli', ['-h', loopback, '-p', String(redisPort), 'PING'],
      { env: { ...clean, REDISCLI_AUTH: redisPw }, encoding: 'utf8', timeout: 800 }).stdout?.trim() === 'PONG', 'owned Redis');
    let apiChild = await startApi();
    const vite = start(process.execPath, [join(root, 'scripts/first-fleet-vite.mjs')],
      { ...clean, FLEET_WEB_PORT: String(webPort), VITE_REST_API_URL: api, VITE_GRAPHQL_URL: api + '/graphql', VITE_WS_URL: api,
        VITE_MOCK_PREVIEW: 'false', VITE_AUTH_BYPASS: 'false' }, 'web', join(root, 'frontend'));
    await until(async () => {
      assert.ok(running(vite), 'Owned frontend exited before startup');
      try { return (await fetch(web + '/login', { redirect: 'error', signal: AbortSignal.timeout(1000) })).ok; }
      catch { return false; }
    }, 'real local frontend');
    // Local-config authenticates one identity per process. Restart only our own API
    // with a different fixed synthetic role; never mint a token or grant a role to an existing session.
    const driverEmail = 'driver@first-fleet.example.test';
    const secondOwnerEmail = 'second-owner@first-fleet.example.test';
    async function useActor(role) {
      assert.ok(['owner', 'driver', 'secondOwner'].includes(role));
      await stop(apiChild);
      apiChild = await startApi(role === 'driver' ? {
        AUTH_ADMIN_EMAIL: driverEmail, AUTH_ADMIN_ROLE: 'DRIVER', AUTH_ADMIN_ROLES: 'DRIVER',
      } : role === 'secondOwner' ? { AUTH_ADMIN_EMAIL: secondOwnerEmail } : {});
    }
    function runLocalPostgresSuite(spec, testNamePattern) {
      assert.match(spec, /^src\/(?:[a-z0-9-]+\/)+[a-z0-9-]+(?:\.[a-z0-9-]+)*\.postgres\.spec\.ts$/);
      const backend = join(root, 'backend');
      assert.ok(existsSync(join(backend, spec)), 'Named local PostgreSQL spec must exist');
      return run(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', spec,
        ...(testNamePattern ? ['--testNamePattern', testNamePattern] : [])], {
        ...runtime, TROVAN6_TEST_DATABASE_URL: runtime.DATABASE_URL, TROVAN6_TEST_REDIS_URL: runtime.REDIS_URL,
      }, undefined, backend);
    }
    function runBackendVerification() {
      // Same full Vitest job as the repository's disposable P0 harness.
      // Deliberately do not inject application/provider config into unit tests.
      const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'vitest.config.ts'], {
        cwd: join(root, 'backend'), env: { ...clean, CI: 'true', NO_COLOR: '1',
          TROVAN6_TEST_DATABASE_URL: runtime.DATABASE_URL, TROVAN6_TEST_REDIS_URL: runtime.REDIS_URL },
        encoding: 'utf8', maxBuffer: 16e6, timeout: 300000,
      });
      // Don't copy test payloads, credentials or connection URLs into the handoff.
      const text = [result.stdout, result.stderr].join('\n').replace(/\u001b\[[0-9;]*m/g, '');
      const lines = text.split('\n').map(line => line.trim()).filter(line =>
        /^(Test Files|Tests\s|Duration\s|Errors\s)/.test(line) || /^FAIL\s+src\/[\w/.-]+\.spec\.ts/.test(line));
      console.log(lines.join('\n'));
      assert.equal(result.error?.code, undefined, 'Disposable backend suite did not finish normally');
      assert.equal(result.status, 0, 'One or more backend checks failed; inspect named tests in another disposable run');
      assert.ok(lines.some(line => /^Tests\s+\d+ passed/.test(line)), 'Missing backend result summary');
    }
    // Only pass the identity of the container we launched, never a caller-supplied
    // database, password or container selector. Enrollment returns before this.
    const retainedCluster = retainedPg && Object.freeze({ container: retainedPg, dockerHost, pgPort, scratch });
    return await callback({ api, web, ownerEmail, driverEmail, secondOwnerEmail, password, dbName, checkDb, useActor, runLocalPostgresSuite, runBackendVerification, retainedCluster });
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    try {
      if (offline?.listening) await new Promise((ok, fail) => offline.close(error => error ? fail(error) : ok()));
      for (const child of children.reverse()) await stop(child);
    }
    finally {
      if (retainedPg) {
        try {
          stopRetainedPostgis(docker, retainedPg);
        } catch (shutdownError) {
          if (primaryFailure) throw new AggregateError([primaryFailure, shutdownError], 'Rehearsal and PostGIS shutdown both failed');
          throw shutdownError;
        }
      }
      if (pgStartAttempted) {
        const status = () => spawnSync(pgCommand('pg_ctl'), ['-D', pgData, 'status'], {
          env: clean, cwd: work, stdio: 'ignore', timeout: 5000,
        }).status;
        // A failed -w start can still leave a postmaster alive. Never erase
        // an active or uncertain instance; pg_ctl exit 3 means not running.
        if (status() === 0) run(pgCommand('pg_ctl'), ['-D', pgData, '-w', '-m', 'fast', 'stop']);
        if (status() !== 3) throw new Error('PostgreSQL shutdown not verified; preserved only this run at ' + scratch + ' and ' + socketDir);
      }
      // Only directories returned by this invocation of mkdtemp, never caller-supplied paths.
      if (process.env.FLEET_RETAIN_FIXTURES === '1') console.log('Retained local fixture:', scratch, socketDir);
      else { rmSync(socketDir, { recursive: true }); rmSync(scratch, { recursive: true }); }
    }
  }
}
