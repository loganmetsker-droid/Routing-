const fs = require('fs');
const path = require('path');
const { DataSource } = require('typeorm');
const { Client } = require('pg');
const dotenv = require('dotenv');
const { chooseMigrationBaseline } = require('./migration-runtime');
require('reflect-metadata');

const TRACKED_TABLES = [
  'drivers',
  'vehicles',
  'routes',
  'customers',
  'jobs',
  'reroute_requests',
  'dispatch_events',
  'route_versions',
  'organizations',
  'app_users',
  'organization_memberships',
  'depots',
  'job_stops',
  'route_plans',
  'route_plan_groups',
  'route_plan_stops',
  'route_run_stops',
  'route_assignments',
  'stop_events',
  'exceptions',
  'proof_artifacts',
  'audit_logs',
];

function migrationTransport(env = process.env, nodeEnv = env.NODE_ENV) {
  const compiled = path.join(__dirname, 'dist/backend/src/config/database-ssl.util.js');
  if (!fs.existsSync(compiled)) require('ts-node/register/transpile-only');
  const { databaseTransport } = require(fs.existsSync(compiled)
    ? compiled : './src/config/database-ssl.util.ts');
  return databaseTransport({
    databaseUrl: env.DATABASE_URL,
    nodeEnv,
    caPath: env.DB_SSL_CA_PATH,
    allowSelfSigned: env.DB_SSL_ALLOW_SELF_SIGNED === 'true',
  });
}

function createTypeOrmDataSource(env = process.env, guardedTransport) {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is not set');
  }

  const useDist = fs.existsSync(path.join(__dirname, 'dist', 'backend', 'src', 'database', 'migrations'));
  if (!useDist) {
    require('ts-node/register/transpile-only');
  }

  const transport = guardedTransport || migrationTransport(env);
  return new DataSource({
    type: 'postgres',
    url: transport.url,
    entities: [
      useDist
        ? path.join(__dirname, 'dist', 'backend', 'src', '**', '*.entity.js')
        : path.join(__dirname, 'src', '**', '*.entity.ts'),
    ],
    migrations: [
      useDist
        ? path.join(__dirname, 'dist', 'backend', 'src', 'database', 'migrations', '*.js')
        : path.join(__dirname, 'src', 'database', 'migrations', '*.ts'),
    ],
    synchronize: false,
    logging: guardedTransport ? false : ['error', 'warn', 'migration'],
    ssl: transport.ssl,
    ...(guardedTransport ? {
      schema: 'public',
      dropSchema: false,
      migrationsRun: false,
      installExtensions: false,
      migrationsTableName: 'migrations',
      // TypeORM's built-in migration logger can print driver details even when
      // logging is false. The staging CLI emits its own bounded receipt.
      logger: Object.fromEntries(['logQuery', 'logQueryError', 'logQuerySlow',
        'logSchemaBuild', 'logMigration', 'log'].map(method => [method, () => {}])),
      extra: { max: 1, connectionTimeoutMillis: 5000, ssl: guardedTransport.ssl },
    } : {}),
  });
}

async function ensureMigrationMetadata(client) {
  await client.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
  await client.query(`
    CREATE TABLE IF NOT EXISTS migrations (
      id SERIAL PRIMARY KEY,
      timestamp BIGINT NOT NULL,
      name VARCHAR(255) NOT NULL
    )
  `);
}

async function inspectSchema(client) {
  const tables = {};
  const columns = {};

  const tableRows = await client.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
  );
  for (const row of tableRows.rows) {
    tables[row.table_name] = true;
  }

  for (const table of TRACKED_TABLES) {
    if (!tables[table]) continue;
    const result = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
      [table],
    );
    columns[table] = result.rows.map((row) => row.column_name);
  }

  const migrationCount = Number((await client.query('SELECT COUNT(*)::int AS count FROM migrations')).rows[0].count || 0);
  return { tables, columns, migrationCount };
}

async function baselineExistingSchema(client) {
  const schema = await inspectSchema(client);
  const baseline = chooseMigrationBaseline(schema);
  if (!baseline.length) {
    console.log('No migration baseline reconciliation needed.');
    return;
  }

  const existing = new Set(
    (await client.query('SELECT name FROM migrations')).rows.map((row) => row.name),
  );

  let inserted = 0;
  for (const migration of baseline) {
    if (existing.has(migration.name)) continue;
    await client.query(
      'INSERT INTO migrations(timestamp, name) VALUES($1, $2)',
      [migration.timestamp, migration.name],
    );
    inserted += 1;
  }

  if (inserted > 0) {
    console.log(`Baselined ${inserted} existing migration(s) from live schema reality.`);
  } else {
    console.log('Migration baseline already matches the live schema.');
  }
}

async function runMigrations() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is not set');
  }

  const client = new Client({
    connectionString: migrationTransport().url,
    ssl: migrationTransport().ssl,
  });

  const dataSource = createTypeOrmDataSource();

  try {
    console.log('='.repeat(60));
    console.log('Starting Database Migrations');
    console.log('='.repeat(60));

    await client.connect();
    console.log('Connected to database');

    await ensureMigrationMetadata(client);
    await baselineExistingSchema(client);

    await dataSource.initialize();
    const migrations = await dataSource.runMigrations({ transaction: 'all' });

    if (migrations.length === 0) {
      console.log('No pending TypeORM migrations.');
    } else {
      console.log(`Executed ${migrations.length} migration(s):`);
      for (const migration of migrations) {
        console.log(`  - ${migration.name}`);
      }
    }

    console.log('='.repeat(60));
    console.log('Migration pass complete');
    console.log('='.repeat(60));
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
    await client.end();
  }
}

function stagingPreflightTarget(env) {
  const parse = (input) => {
    const url = new URL(input);
    const login = decodeURIComponent(url.username);
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
        !/^[\w.-]+$/.test(login) || !/^[\w.-]+$/.test(database) || url.hash) {
      throw new Error('Invalid target');
    }
    return { url, login, database, port: url.port || '5432' };
  };
  try {
    const actual = parse(env.DATABASE_URL);
    const expected = parse(env.TROVAN_STAGING_DB_EXPECTED_TARGET);
    const options = Array.from(actual.url.searchParams);
    if (expected.url.password || expected.url.search || !actual.url.password || env.PGOPTIONS ||
        !/^[\w.-]+$/.test(env.TROVAN_STAGING_DB_EXPECTED_ROLE || '') ||
        options.length > 1 || options.some(([key, value]) => key !== 'sslmode' || !['require', 'verify-full'].includes(value)) ||
        actual.login !== expected.login || actual.database !== expected.database || actual.port !== expected.port ||
        actual.url.hostname !== expected.url.hostname) {
      throw new Error('Unapproved target');
    }
    return { database: expected.database, role: env.TROVAN_STAGING_DB_EXPECTED_ROLE };
  } catch {
    throw new Error('STAGING_DB_TARGET_REJECTED');
  }
}

const STAGING_CATALOG_CHECK = `SELECT
  current_database() AS database_name,
  current_user AS database_role,
  current_schema() AS current_schema,
  current_setting('transaction_read_only') = 'on' AS read_only,
  current_setting('server_version_num')::int AS server_version_num,
  (SELECT count(*)::int FROM pg_catalog.pg_available_extensions
   WHERE name IN ('postgis', 'uuid-ossp')) AS available_extensions,
  (SELECT count(*)::int FROM pg_catalog.pg_extension
   WHERE extname IN ('postgis', 'uuid-ossp')) AS installed_extensions,
  EXISTS (SELECT 1 FROM pg_catalog.pg_class AS ledger
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = ledger.relnamespace
    WHERE namespace.nspname = 'public' AND ledger.relname = 'migrations'
      AND ledger.relkind = 'r') AS has_ledger,
  (SELECT count(*)::int
   FROM pg_catalog.pg_class AS relation
   JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
   WHERE namespace.nspname = 'public' AND relation.relkind IN ('r', 'p', 'f', 'v', 'm', 'S')
   AND NOT EXISTS (
     SELECT 1 FROM pg_catalog.pg_depend AS dependency
     WHERE dependency.classid = 'pg_catalog.pg_class'::regclass AND dependency.objid = relation.oid
     AND dependency.refclassid = 'pg_catalog.pg_extension'::regclass AND dependency.deptype = 'e'
   )) AS existing_relations`;

// Never log a driver error, stack, endpoint, or server-supplied text here.
function stagingConnectionFailure(code) {
  switch (code) {
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'STAGING_DB_DNS_FAILED';
    case 'ECONNRESET': return 'STAGING_DB_CONNECTION_RESET';
    case 'ECONNREFUSED': return 'STAGING_DB_CONNECTION_REFUSED';
    case 'ETIMEDOUT': case 'EHOSTUNREACH': case 'ENETUNREACH': return 'STAGING_DB_UNREACHABLE';
    case 'ERR_TLS_CERT_ALTNAME_INVALID': case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT': case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      return 'STAGING_DB_CERTIFICATE_REJECTED';
    case '28P01': case '28000': return 'STAGING_DB_LOGIN_REJECTED';
    case '3D000': return 'STAGING_DB_DATABASE_NOT_FOUND';
    default: return 'STAGING_DB_PROBE_FAILED';
  }
}

async function runStagingPreflight(env = process.env, ClientClass = Client) {
  const expected = stagingPreflightTarget(env);
  let transport;
  try {
    transport = migrationTransport(env, 'production');
    if (!transport.ssl || transport.ssl.rejectUnauthorized !== true) throw new Error('TLS required');
  } catch {
    throw new Error('STAGING_DB_TLS_REJECTED');
  }

  let client;
  let row;
  let connected = false;
  try {
    client = new ClientClass({
      connectionString: transport.url,
      ssl: transport.ssl,
      connectionTimeoutMillis: 5000,
      query_timeout: 6000,
      application_name: 'trovan-staging-db-preflight',
    });
    await client.connect();
    connected = true;
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5s'");
    ({ rows: [row] } = await client.query(STAGING_CATALOG_CHECK));
    await client.query('ROLLBACK');
  } catch (error) {
    throw new Error(connected ? 'STAGING_DB_PROBE_FAILED' : stagingConnectionFailure(error?.code));
  } finally {
    // Disconnect also rolls back if the probe failed before the explicit rollback.
    if (client) await client.end().catch(() => { throw new Error('STAGING_DB_PROBE_FAILED'); });
  }

  if (row?.database_name !== expected.database || row.database_role !== expected.role || row.current_schema !== 'public') {
    throw new Error('STAGING_DB_IDENTITY_MISMATCH');
  }
  if (row.read_only !== true) throw new Error('STAGING_DB_READ_ONLY_NOT_CONFIRMED');
  if (row.available_extensions !== 2) throw new Error('STAGING_DB_REQUIRED_EXTENSIONS_MISSING');
  if (row.existing_relations !== 0) throw new Error('STAGING_DB_SCHEMA_NOT_EMPTY');
  if (!Number.isSafeInteger(row.server_version_num) || row.server_version_num <= 0) throw new Error('STAGING_DB_PROBE_FAILED');
  return { ok: true, readOnly: true, tlsVerified: true, serverVersionNum: row.server_version_num };
}

module.exports = { migrationTransport, createTypeOrmDataSource, runStagingPreflight, stagingPreflightTarget, STAGING_CATALOG_CHECK };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--preflight-staging') {
    // A hosted preflight uses only explicit process variables. Never silently load a local .env.
    runStagingPreflight().then((receipt) => console.log(JSON.stringify(receipt))).catch((error) => {
      const code = /^STAGING_DB_[A-Z_]+$/.test(error?.message) ? error.message : 'STAGING_DB_PROBE_FAILED';
      console.error(JSON.stringify({ ok: false, error: code }));
      process.exitCode = 1;
    });
  } else if (args.length) {
    console.error('Usage: node run-migration.js [--preflight-staging]');
    process.exitCode = 1;
  } else if (process.env.NODE_ENV === 'staging' || process.env.TROVAN_DEPLOYMENT_ENV === 'staging' ||
      process.env.TROVAN_IMAGE_MODE === 'staging') {
    console.error(JSON.stringify({ ok: false, error: 'STAGING_DB_GUARDED_COMMAND_REQUIRED' }));
    process.exitCode = 1;
  } else {
    dotenv.config({ path: path.join(__dirname, '.env.local') });
    dotenv.config({ path: path.join(__dirname, '.env') });
    runMigrations().catch((error) => {
      console.error('='.repeat(60));
      console.error('Migration failed:');
      console.error(error && error.stack ? error.stack : error);
      console.error('='.repeat(60));
      process.exit(1);
    });
  }
}
