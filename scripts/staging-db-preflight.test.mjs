import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { runStagingPreflight } = require('../backend/run-migration.js');
const runner = new URL('../backend/run-migration.js', import.meta.url);
const baseEnv = {
  DATABASE_URL: 'postgresql://stage_user.stage_project:fake-secret@staging.example.invalid:5432/postgres?sslmode=require',
  TROVAN_STAGING_DB_EXPECTED_TARGET: 'postgresql://stage_user.stage_project@staging.example.invalid/postgres',
  TROVAN_STAGING_DB_EXPECTED_ROLE: 'stage_user',
};
const receipt = {
  database_name: 'postgres', database_role: 'stage_user', current_schema: 'public',
  read_only: true, server_version_num: 170011, available_extensions: 2, existing_relations: 0,
};

function fixture(row = receipt, queryError) {
  const trace = [];
  let options;
  class TestClient {
    constructor(value) { options = value; }
    async connect() { trace.push('connect'); }
    async query(sql) {
      trace.push(sql);
      if (sql.startsWith('SELECT')) {
        if (queryError) throw queryError;
        return { rows: [row] };
      }
      return { rows: [] };
    }
    async end() { trace.push('end'); }
  }
  return { TestClient, trace, options: () => options };
}

test('preflight explicitly opens and ends a read-only transaction using the app TLS contract', async () => {
  const f = fixture();
  const result = await runStagingPreflight(baseEnv, f.TestClient);
  assert.deepEqual(result, { ok: true, readOnly: true, tlsVerified: true, serverVersionNum: 170011 });
  assert.deepEqual(f.options().ssl, { rejectUnauthorized: true });
  assert.equal(f.options().connectionTimeoutMillis, 5000);
  assert.equal(new URL(f.options().connectionString).search, '');
  assert.deepEqual(f.trace.slice(0, 3), ['connect', 'BEGIN READ ONLY', "SET LOCAL statement_timeout = '5s'"]);
  assert.match(f.trace[3], /^SELECT/);
  assert.match(f.trace[3], /pg_available_extensions/);
  assert.match(f.trace[3], /pg_depend/);
  assert.deepEqual(f.trace.slice(4), ['ROLLBACK', 'end']);
  assert.doesNotMatch(JSON.stringify(result), /stage_user|stage_project|fake-secret|invalid/);
});

test('unpinned hosts, pooler identities, databases and URLs with override parameters cannot open a connection', async () => {
  for (const env of [
    { ...baseEnv, TROVAN_STAGING_DB_EXPECTED_TARGET: '' },
    { ...baseEnv, TROVAN_STAGING_DB_EXPECTED_ROLE: '' },
    { ...baseEnv, DATABASE_URL: baseEnv.DATABASE_URL.replace('staging.example.invalid', 'wrong.example.invalid') },
    { ...baseEnv, DATABASE_URL: baseEnv.DATABASE_URL.replace('stage_project', 'wrong_project') },
    { ...baseEnv, DATABASE_URL: baseEnv.DATABASE_URL.replace('/postgres?', '/wrong?') },
    { ...baseEnv, DATABASE_URL: baseEnv.DATABASE_URL.replace(':5432', ':6543') },
    { ...baseEnv, DATABASE_URL: baseEnv.DATABASE_URL + '&host=wrong.example.invalid' },
    { ...baseEnv, DATABASE_URL: baseEnv.DATABASE_URL.replace('sslmode=require', 'sslmode=disable') },
    { ...baseEnv, DB_SSL_ALLOW_SELF_SIGNED: 'true' },
    { ...baseEnv, PGOPTIONS: '-c search_path=wrong' },
  ]) {
    const f = fixture();
    await assert.rejects(runStagingPreflight(env, f.TestClient), /STAGING_DB_(TARGET|TLS)_REJECTED/);
    assert.equal(f.options(), undefined);
    assert.deepEqual(f.trace, []);
  }
});

test('preflight fails closed if the server identity, read-only state, extensions or empty schema disagree', async () => {
  for (const [patch, code] of [
    [{ database_name: 'wrong' }, 'IDENTITY_MISMATCH'],
    [{ database_role: 'wrong' }, 'IDENTITY_MISMATCH'],
    [{ current_schema: 'wrong' }, 'IDENTITY_MISMATCH'],
    [{ read_only: false }, 'READ_ONLY_NOT_CONFIRMED'],
    [{ available_extensions: 1 }, 'REQUIRED_EXTENSIONS_MISSING'],
    [{ existing_relations: 1 }, 'SCHEMA_NOT_EMPTY'],
  ]) {
    const f = fixture({ ...receipt, ...patch });
    await assert.rejects(runStagingPreflight(baseEnv, f.TestClient), { message: 'STAGING_DB_' + code });
    assert.deepEqual(f.trace.slice(-2), ['ROLLBACK', 'end']);
  }
});

test('connection failures give bounded diagnostics without executing SQL or exposing driver details', async () => {
  for (const [code, reason] of [
    ['ENOTFOUND', 'DNS_FAILED'], ['ECONNRESET', 'CONNECTION_RESET'],
    ['ECONNREFUSED', 'CONNECTION_REFUSED'], ['ETIMEDOUT', 'UNREACHABLE'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'CERTIFICATE_REJECTED'], ['SELF_SIGNED_CERT_IN_CHAIN', 'CERTIFICATE_REJECTED'],
    ['3D000', 'DATABASE_NOT_FOUND'], ['28P01', 'LOGIN_REJECTED'], ['secret-in-code', 'PROBE_FAILED'],
  ]) {
    const f = fixture();
    class Offline extends f.TestClient {
      async connect() { throw Object.assign(new Error('secret-in-error'), { code }); }
    }
    await assert.rejects(runStagingPreflight(baseEnv, Offline), { message: 'STAGING_DB_' + reason });
    assert.deepEqual(f.trace, ['end']);
  }
});

test('probe does not expose raw driver or SQL error details and closes the client', async () => {
  const f = fixture(receipt, new Error('driver details fake-secret postgresql://sensitive'));
  await assert.rejects(runStagingPreflight(baseEnv, f.TestClient), { message: 'STAGING_DB_PROBE_FAILED' });
  assert.equal(f.trace.at(-1), 'end');
});

test('CLI rejects unsupported arguments and refuses unapproved preflight without reading dotenv', () => {
  const env = { PATH: process.env.PATH, DOTENV_CONFIG_DEBUG: 'true' };
  for (const [args, result] of [
    [['--preflight-staging', '--unknown'], 'Usage:'],
    [['--dry-run'], 'Usage:'],
    [['--preflight-staging'], 'STAGING_DB_TARGET_REJECTED'],
  ]) {
    const reply = spawnSync(process.execPath, [decodeURIComponent(runner.pathname), ...args], {
      env, encoding: 'utf8', timeout: 10000,
    });
    assert.ok(reply.status > 0, String(reply.error || reply.status));
    assert.ok(reply.stderr.includes(result), reply.stderr);
    assert.doesNotMatch(reply.stdout + reply.stderr, /Starting Database Migrations|injecting env|dotenv@/);
  }
});
