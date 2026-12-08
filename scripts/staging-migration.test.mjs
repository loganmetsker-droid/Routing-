import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { runStageMigration } = require('../backend/staging-migration.cjs');
const sha = 'a'.repeat(40);
const stage = {
  NODE_ENV: 'production', TROVAN_DEPLOYMENT_ENV: 'staging', RENDER_GIT_COMMIT: sha,
  TROVAN_STAGING_MIGRATION_APPROVED_SHA: sha, TROVAN_STAGING_MIGRATION_SCHEMA_MODE: 'fresh',
  DATABASE_URL: 'postgresql://stage_login:synthetic-only@staging.invalid/trovan_test?sslmode=require',
  TROVAN_STAGING_DB_EXPECTED_TARGET: 'postgresql://stage_login@staging.invalid/trovan_test',
  TROVAN_STAGING_DB_EXPECTED_ROLE: 'stage_login',
};
const first = { name: 'Initial1700000000000', timestamp: 1700000000000 };
const second = { name: 'Followup1700001000000', timestamp: 1700001000000 };

// Every apparent write here is an in-memory action on an injected double.
// The read-only packaged integration is the only test using actual PostgreSQL.
function fixture({ identity, initial = [], lock = true, fail, finalLedger, migrationSet } = {}) {
  const trace = [];
  let workingLedger = initial.slice();
  const runner = {
    isTransactionActive: false,
    readOnly: false,
    async connect() { trace.push('connect'); },
    async startTransaction(level) {
      assert.equal(level, 'READ COMMITTED');
      trace.push('begin');
      this.isTransactionActive = true;
    },
    async query(sql) {
      assert.equal(this.isTransactionActive, true);
      if (sql === 'SET TRANSACTION READ ONLY') {
        trace.push('read-only'); this.readOnly = true; return [];
      }
      if (sql.startsWith('SET LOCAL ')) return [];
      if (sql.includes('pg_try_advisory_xact_lock')) { trace.push('try-lock'); return [{ held: lock }]; }
      if (sql.includes('current_database()')) {
        trace.push('catalog');
        return [{
          database_name: 'trovan_test', database_role: 'stage_login', current_schema: 'public',
          read_only: this.readOnly, available_extensions: 2, installed_extensions: initial.length ? 2 : 0,
          existing_relations: initial.length ? 3 : 0, has_ledger: initial.length > 0, ...identity,
        }];
      }
      assert.equal(sql, 'SELECT timestamp, name FROM public.migrations ORDER BY id');
      trace.push('ledger');
      return workingLedger.map(row => ({ ...row, timestamp: String(row.timestamp) }));
    },
    async commitTransaction() { trace.push('commit'); this.isTransactionActive = false; },
    async rollbackTransaction() { trace.push('rollback'); this.isTransactionActive = false; workingLedger = initial.slice(); },
    async release() { trace.push('release'); },
  };
  const fakeMigration = (item) => ({
    name: item.name,
    async up() { throw new Error('Test must never invoke a migration'); },
  });
  const dataSource = {
    migrations: migrationSet || [fakeMigration(second), fakeMigration(first)],
    isInitialized: false,
    async initialize() { trace.push('initialize'); this.isInitialized = true; },
    createQueryRunner() { return runner; },
    async destroy() { trace.push('destroy'); this.isInitialized = false; },
  };
  return {
    trace,
    dependencies: {
      createDataSource(env, transport) {
        assert.equal(transport.ssl.rejectUnauthorized, true);
        assert.equal(new URL(transport.url).search, '');
        assert.equal(new URL(transport.url).hostname, new URL(env.TROVAN_STAGING_DB_EXPECTED_TARGET).hostname);
        trace.push('target-configured');
        return dataSource;
      },
      createExecutor(source, suppliedRunner) {
        assert.equal(source, dataSource);
        assert.equal(suppliedRunner, runner);
        assert.equal(runner.isTransactionActive, true);
        assert.equal(runner.readOnly, false);
        return {
          async executePendingMigrations() {
            assert.equal(this.transaction, 'all');
            assert.equal(this.fake, false);
            trace.push('simulated-apply');
            if (fail) throw new Error('synthetic migration failure');
            const pending = [first, second].slice(initial.length);
            workingLedger = finalLedger || [...initial, ...pending];
            return pending;
          },
        };
      },
    },
  };
}

test('refuses unapproved releases and changed connection targets before creating a data source', async () => {
  for (const [patch, code] of [
    [{ TROVAN_DEPLOYMENT_ENV: 'production' }, 'CONFIG_REJECTED'],
    [{ TROVAN_STAGING_MIGRATION_SCHEMA_MODE: 'default' }, 'CONFIG_REJECTED'],
    [{ RENDER_GIT_COMMIT: 'short' }, 'CONFIG_REJECTED'],
    [{ TROVAN_STAGING_MIGRATION_APPROVED_SHA: 'b'.repeat(40) }, 'SHA_NOT_APPROVED'],
    [{ DATABASE_URL: stage.DATABASE_URL.replace('staging.invalid', 'production.invalid') }, 'TARGET_REJECTED'],
    [{ DB_SSL_ALLOW_SELF_SIGNED: 'true' }, 'TLS_REJECTED'],
  ]) {
    const f = fixture();
    await assert.rejects(runStageMigration('apply', { ...stage, ...patch }, f.dependencies), new RegExp(code));
    assert.deepEqual(f.trace, []);
  }
});

test('fresh and upgrade plans are truly read-only, with no approval or migration executor required', async () => {
  for (const entry of [{ mode: 'fresh', initial: [] }, { mode: 'upgrade', initial: [first] }]) {
    const f = fixture({ initial: entry.initial });
    const result = await runStageMigration('plan', {
      ...stage, TROVAN_STAGING_MIGRATION_SCHEMA_MODE: entry.mode, TROVAN_STAGING_MIGRATION_APPROVED_SHA: '',
    }, f.dependencies);
    assert.equal(result.readOnly, true);
    assert.equal(result.sha, sha);
    assert.deepEqual(result.pending, [first.name, second.name].slice(entry.initial.length));
    assert.deepEqual(f.trace, ['target-configured', 'initialize', 'connect', 'begin', 'read-only',
      'catalog', ...(entry.initial.length ? ['ledger'] : []), 'rollback', 'release', 'destroy']);
  }
});

test('wrong server identity, nonempty fresh schema and a competing deploy cannot reach the executor', async () => {
  for (const [options, code] of [
    [{ identity: { database_role: 'wrong' } }, 'IDENTITY_MISMATCH'],
    [{ identity: { existing_relations: 2 } }, 'SCHEMA_NOT_EMPTY'],
    [{ identity: { read_only: true } }, 'TRANSACTION_MISMATCH'],
    [{ lock: false }, 'MIGRATION_LOCKED'],
  ]) {
    const f = fixture(options);
    await assert.rejects(runStageMigration('apply', stage, f.dependencies), new RegExp(code));
    assert.equal(f.trace.includes('simulated-apply'), false);
    assert.deepEqual(f.trace.slice(-3), ['rollback', 'release', 'destroy']);
  }
});

test('staging upgrade refuses unknown, reordered, unmatched and empty ledgers', async () => {
  const env = { ...stage, TROVAN_STAGING_MIGRATION_SCHEMA_MODE: 'upgrade' };
  for (const initial of [[second], [first, { ...second, name: 'Unknown1700001000000' }], [{ ...first, timestamp: first.timestamp + 1 }], []]) {
    const f = fixture({ initial });
    await assert.rejects(runStageMigration('apply', env, f.dependencies), /LEDGER_MISMATCH/);
    assert.equal(f.trace.includes('simulated-apply'), false);
  }
});

test('simulated apply validates readback on the same transaction before commit and skips completed releases', async () => {
  const f = fixture();
  const result = await runStageMigration('apply', stage, f.dependencies);
  assert.deepEqual(result.applied, [first.name, second.name]);
  assert.deepEqual(f.trace.slice(-8), ['begin', 'try-lock', 'catalog', 'simulated-apply', 'ledger', 'commit', 'release', 'destroy']);

  const done = fixture({ initial: [first, second] });
  const noop = await runStageMigration('apply', { ...stage, TROVAN_STAGING_MIGRATION_SCHEMA_MODE: 'upgrade' }, done.dependencies);
  assert.deepEqual(noop.applied, []);
  assert.equal(done.trace.includes('simulated-apply'), false);
});

test('a simulated executor failure or ledger readback mismatch rolls back before releasing the connection', async () => {
  for (const [options, pattern] of [[{ fail: true }, /synthetic migration failure/], [{ finalLedger: [first] }, /READBACK_MISMATCH/]]) {
    const f = fixture(options);
    await assert.rejects(runStageMigration('apply', stage, f.dependencies), pattern);
    assert.equal(f.trace.includes('commit'), false);
    assert.deepEqual(f.trace.slice(-3), ['rollback', 'release', 'destroy']);
  }
});

test('legacy no-argument migrator is disabled for staged runtime before loading dotenv or a database', () => {
  const cli = fileURLToPath(new URL('../backend/run-migration.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli], {
    env: { NODE_ENV: 'production', TROVAN_DEPLOYMENT_ENV: 'staging' }, encoding: 'utf8', timeout: 8_000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { ok: false, error: 'STAGING_DB_GUARDED_COMMAND_REQUIRED' });
});
