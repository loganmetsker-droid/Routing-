'use strict';

const { MigrationExecutor } = require('typeorm');
const {
  createTypeOrmDataSource, migrationTransport, stagingPreflightTarget, STAGING_CATALOG_CHECK,
} = require('./run-migration');

const shaPattern = /^[a-f0-9]{40}$/;
const ledgerQuery = 'SELECT timestamp, name FROM public.migrations ORDER BY id';

function stageMigrationConfig(action, env) {
  const sha = env.RENDER_GIT_COMMIT;
  const schemaMode = env.TROVAN_STAGING_MIGRATION_SCHEMA_MODE;
  if (!['plan', 'apply'].includes(action) || env.TROVAN_DEPLOYMENT_ENV !== 'staging' ||
      env.NODE_ENV !== 'production' || !shaPattern.test(sha || '') || !['fresh', 'upgrade'].includes(schemaMode)) {
    throw new Error('STAGING_DB_MIGRATION_CONFIG_REJECTED');
  }
  if (action === 'apply' && env.TROVAN_STAGING_MIGRATION_APPROVED_SHA !== sha) {
    throw new Error('STAGING_DB_MIGRATION_SHA_NOT_APPROVED');
  }
  const expected = stagingPreflightTarget(env);
  let transport;
  try {
    transport = migrationTransport(env, 'production');
    if (transport.ssl?.rejectUnauthorized !== true) throw new Error();
  } catch {
    throw new Error('STAGING_DB_TLS_REJECTED');
  }
  return { expected, transport, schemaMode, sha };
}

function orderedMigrations(migrations) {
  const result = migrations.map(migration => {
    const name = migration.name || migration.constructor.name;
    const timestamp = Number(name.slice(-13));
    if (!/^[A-Za-z][A-Za-z0-9_]*\d{13}$/.test(name) || !Number.isSafeInteger(timestamp) ||
        typeof migration.up !== 'function' || migration.transaction !== undefined) {
      throw new Error('STAGING_DB_MIGRATION_SET_INVALID');
    }
    return { name, timestamp };
  }).sort((a, b) => a.timestamp - b.timestamp);
  if (result.length === 0 || new Set(result.map(item => item.timestamp)).size !== result.length) {
    throw new Error('STAGING_DB_MIGRATION_SET_INVALID');
  }
  return result;
}

function matchesLedger(ledger, migrations) {
  return ledger.length <= migrations.length && ledger.every((row, index) =>
    row.name === migrations[index].name && String(row.timestamp) === String(migrations[index].timestamp));
}

async function runStageMigration(action, env = process.env, dependencies = {}) {
  const config = stageMigrationConfig(action, env);
  const makeDataSource = dependencies.createDataSource || createTypeOrmDataSource;
  const makeExecutor = dependencies.createExecutor || ((source, runner) => new MigrationExecutor(source, runner));
  const dataSource = makeDataSource(env, config.transport);
  const readOnly = action === 'plan';
  let runner;
  try {
    await dataSource.initialize();
    const migrations = orderedMigrations(dataSource.migrations);
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction('READ COMMITTED');
    if (readOnly) await runner.query('SET TRANSACTION READ ONLY');
    await runner.query("SET LOCAL statement_timeout = '120s'");
    await runner.query("SET LOCAL lock_timeout = '10s'");
    if (!readOnly) {
      const [lock] = await runner.query('SELECT pg_catalog.pg_try_advisory_xact_lock(1953656694, 94261424) AS held');
      if (lock?.held !== true) throw new Error('STAGING_DB_MIGRATION_LOCKED');
    }
    const [identity] = await runner.query(STAGING_CATALOG_CHECK);
    if (identity?.database_name !== config.expected.database ||
        identity.database_role !== config.expected.role || identity.current_schema !== 'public') {
      throw new Error('STAGING_DB_IDENTITY_MISMATCH');
    }
    if (identity.read_only !== readOnly) throw new Error('STAGING_DB_MIGRATION_TRANSACTION_MISMATCH');
    if (identity.available_extensions !== 2) throw new Error('STAGING_DB_REQUIRED_EXTENSIONS_MISSING');

    let ledger = [];
    if (config.schemaMode === 'fresh') {
      if (identity.existing_relations !== 0 || identity.has_ledger !== false) {
        throw new Error('STAGING_DB_SCHEMA_NOT_EMPTY');
      }
    } else {
      if (identity.has_ledger !== true || identity.installed_extensions !== 2) {
        throw new Error('STAGING_DB_MIGRATION_LEDGER_MISMATCH');
      }
      ledger = await runner.query(ledgerQuery);
      if (ledger.length === 0 || !matchesLedger(ledger, migrations)) {
        throw new Error('STAGING_DB_MIGRATION_LEDGER_MISMATCH');
      }
    }

    const pending = migrations.slice(ledger.length);
    if (readOnly) {
      await runner.rollbackTransaction();
    } else {
      if (pending.length) {
        const executor = makeExecutor(dataSource, runner);
        executor.transaction = 'all';
        executor.fake = false;
        const applied = await executor.executePendingMigrations();
        const finalLedger = await runner.query(ledgerQuery);
        if (!runner.isTransactionActive || applied.length !== pending.length || !matchesLedger(applied, pending) ||
            finalLedger.length !== migrations.length || !matchesLedger(finalLedger, migrations)) {
          throw new Error('STAGING_DB_MIGRATION_READBACK_MISMATCH');
        }
      }
      await runner.commitTransaction();
    }
    return {
      ok: true, action, readOnly, tlsVerified: true, sha: config.sha, schemaMode: config.schemaMode,
      alreadyApplied: ledger.length, [readOnly ? 'pending' : 'applied']: pending.map(item => item.name),
    };
  } finally {
    try {
      if (runner?.isTransactionActive) await runner.rollbackTransaction();
    } finally {
      try {
        if (runner) await runner.release();
      } finally {
        if (dataSource.isInitialized) await dataSource.destroy();
      }
    }
  }
}

module.exports = { runStageMigration };

if (require.main === module) {
  if (process.argv.length !== 3 || !['--plan', '--apply'].includes(process.argv[2])) {
    console.error('Usage: node staging-migration.cjs --plan|--apply');
    process.exitCode = 1;
  } else {
    runStageMigration(process.argv[2].slice(2)).then(receipt => {
      console.log(JSON.stringify(receipt));
    }).catch(error => {
      const code = /^STAGING_DB_[A-Z_]+$/.test(error?.message) ? error.message : 'STAGING_DB_MIGRATION_FAILED';
      console.error(JSON.stringify({ ok: false, error: code }));
      process.exitCode = 1;
    });
  }
}
