import { mkdtempSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { restoreRunMarker, runRestoreAccessPhase } from './verify-first-fleet-restored-access.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const compose = resolve(root, 'infrastructure/docker/docker-compose.p0-audit.yml');
const project = `trovan6-audit-${randomUUID().slice(0, 8)}`;
const baseEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'SystemRoot'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, env: baseEnv, stdio: 'inherit', timeout: 300000, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
  return String(result.stdout || '').trim();
}
function composeRun(...args) {
  return run('docker', ['compose', '--env-file', '/dev/null', '--project-name', project, '--file', compose, ...args]);
}
async function rehearseLocalRestore(cwd, sourceUrl) {
  // Both names and the Unix socket are fixed to this invocation's disposable
  // container. No supplied backup path, connection URL, or hosted config.
  const source = 'trovan6_audit_p0';
  const restored = 'trovan6_audit_restore';
  const dump = '/tmp/trovan-p0-restore.dump';
  const pg = (...args) => run('docker', ['compose', '--env-file', '/dev/null',
    '--project-name', project, '--file', compose, 'exec', '-T', 'postgres', ...args], { stdio: 'pipe' });
  const dbArgs = ['--host=/var/run/postgresql', '--username=postgres'];
  const snapshot = (name) => JSON.parse(pg('psql', ...dbArgs, '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', name, '-c', `
    SELECT jsonb_build_object(
      'migrations', (SELECT count(*) FROM migrations),
      'migrationRows', (SELECT md5(COALESCE(jsonb_agg(to_jsonb(m) ORDER BY id)::text, '[]')) FROM migrations m),
      'organizations', (SELECT count(*) FROM organizations),
      'routes', (SELECT count(*) FROM routes),
      'jobs', (SELECT count(*) FROM jobs),
      'revokedSessions', (SELECT count(*) FROM auth_sessions WHERE revoked_at IS NOT NULL),
      'routeOwners', (SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(id, organization_id, status) ORDER BY id)::text, '[]')) FROM routes),
      'jobOwners', (SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(id, organization_id, status) ORDER BY id)::text, '[]')) FROM jobs),
      'sessionOwners', (SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(id, organization_id, user_id, revoked_at) ORDER BY id)::text, '[]')) FROM auth_sessions)
    )
  `));
  const nonce = randomUUID();
  const marker = restoreRunMarker(nonce);
  const markOwned = name => pg('psql', ...dbArgs, '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', name, '-c',
    `COMMENT ON DATABASE "${name}" IS '${marker}'`);
  const credentials = { cwd, nonce, jwtSecret: randomBytes(32).toString('hex'), loginPassword: randomBytes(24).toString('hex') };
  markOwned(source);
  const challenge = await runRestoreAccessPhase({ ...credentials, phase: 'prepare', url: sourceUrl });
  const before = snapshot(source);
  assert.ok(before.migrations > 0 && before.organizations >= 2 && before.routes > 0 &&
    before.jobs > 0 && before.revokedSessions > 0, 'Restore input must contain representative synthetic records');
  const start = performance.now();
  pg('pg_dump', ...dbArgs, '-Fc', '-f', dump, source);
  pg('createdb', ...dbArgs, restored);
  pg('pg_restore', ...dbArgs, '--exit-on-error', '--no-owner', '-d', restored, dump);
  assert.deepEqual(snapshot(restored), before);
  assert.deepEqual(snapshot(source), before);
  const restoredUrl = new URL(sourceUrl);
  restoredUrl.pathname = '/' + restored;
  markOwned(restored);
  await runRestoreAccessPhase({ ...credentials, phase: 'verify', url: restoredUrl.href, challenge });
  console.log(`Local restore rehearsal passed in ${Math.round(performance.now() - start)}ms: schema, tenant ownership and revocations matched; new restored app returned owner 200, valid foreign identity 200 / job 404, revoked pre-backup token 401.`);
}
run('docker', ['info', '--format', '{{.ServerVersion}}']);
const endpoint = run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { stdio: 'pipe' });
if (!endpoint.startsWith('unix://')) throw new Error('P0 requires a local Docker socket');
const workspace = mkdtempSync(resolve(tmpdir(), 'trovan6-p0-'));
const cwd = resolve(workspace, 'work');
mkdirSync(cwd);
try {
  composeRun('up', '--detach', '--build', '--wait', '--wait-timeout', '120');
  const port = (service, internal) => {
    const address = run('docker', ['compose', '--env-file', '/dev/null', '-p', project, '-f', compose, 'port', service, String(internal)], { stdio: 'pipe' });
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Docker port must be loopback only');
    return address.split(':')[1];
  };
  const pgPort = port('postgres', 5432);
  const redisPort = port('redis', 6379);
  const routingPort = port('routing-service', 8000);
  const solvedRoutingPort = port('solved-routing-service', 8000);
  run('npm', ['run', 'build', '--workspace=backend']);
  const databaseUrl = `postgresql://postgres:trovan6_p0_only@127.0.0.1:${pgPort}/trovan6_audit_p0`;
  run(process.execPath, ['--test', resolve(root, 'scripts/p0-real-stack.mjs')], { cwd, env: {
    ...baseEnv, NODE_ENV: 'test', DATABASE_URL: databaseUrl, TROVAN6_TEST_DATABASE_URL: databaseUrl,
    DATABASE_HOST: '127.0.0.1', DATABASE_PORT: pgPort, DATABASE_NAME: 'trovan6_audit_p0',
    DATABASE_USER: 'postgres', DATABASE_PASSWORD: 'trovan6_p0_only',
    REDIS_URL: `redis://127.0.0.1:${redisPort}`, AUTH_PROVIDER: 'local-config', ALLOW_LOCAL_AUTH: 'true',
    AUTH_SESSION_ENFORCEMENT: 'true', JWT_SECRET: 'trovan6-p0-integration-only-secret',
    AUTH_ADMIN_EMAIL: 'p0-owner@example.test', AUTH_ADMIN_PASSWORD: 'p0-only-password',
    AUTH_ADMIN_ROLE: 'OWNER', AUTH_ADMIN_ROLES: 'OWNER,ADMIN,DISPATCHER',
    GRAPHQL_ENABLED: 'false', ENABLE_SCHEDULER: '0', QUEUE_REQUIRED: 'true',
    ROUTING_SERVICE_URL: `http://127.0.0.1:${routingPort}`,
    TROVAN6_TEST_ROUTING_SERVICE_URL: `http://127.0.0.1:${routingPort}`,
    TROVAN6_TEST_SOLVED_ROUTING_URL: `http://127.0.0.1:${solvedRoutingPort}`,
    ROUTING_SERVICE_INTERNAL_TOKEN: 'trovan6_p0_only_optimizer_token',
    GEOCODING_PROVIDER: 'disabled', STORAGE_MODE: 'local',
  } });
  if (process.argv.includes('--restore-rehearsal')) await rehearseLocalRestore(cwd, databaseUrl);
  // Run every database-backed regression against this disposable stack too.
  // The earlier CI unit pass intentionally has no database URL and skips them.
  // All workers share one PostGIS instance; avoid overlapping a host CPU's
  // worth of schema migrations. This changes scheduling, not timeouts or coverage.
  run('npm', ['run', 'test', '--workspace=backend', '--', '--maxWorkers=2'], {
    env: {
      ...baseEnv, TROVAN6_TEST_DATABASE_URL: databaseUrl,
      TROVAN6_TEST_REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    },
  });
} catch (error) {
  composeRun('logs', 'routing-service', 'solved-routing-service');
  throw error;
} finally {
  // Only this run's unique project is removed; no initial reset or orphan deletion.
  composeRun('down', '--volumes');
}
