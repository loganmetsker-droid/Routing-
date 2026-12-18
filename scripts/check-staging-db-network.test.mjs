import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkNetwork } from './check-staging-db-network.mjs';

const require = createRequire(import.meta.url);
const { readConfig } = require('../backend/start-stage.cjs');
const { migrationTransport } = require('../backend/run-migration.js');
const { Client } = require('pg');

function fixture(purpose = 'staging') {
  const pins = {
    workspace: 'tea-' + purpose, service: 'srv-' + purpose, region: 'ohio',
    host: 'dpg-' + purpose + '-a.ohio-postgres.render.com',
    database: 'trovan_' + purpose, role: 'test_' + purpose,
    outbound: ['192.0.2.0/24', '198.51.100.8/32'],
  };
  return [
    { ...pins, purpose, excludedWorkspaces: ['tea-live'], excludedHosts: ['db.example.invalid'] },
    { ...pins, port: 5432, privateService: true, storageAutoscaling: false, ipAllowList: [...pins.outbound].reverse() },
  ];
}

test('the real bootstrap and pg driver accept the staging and recovery pins with strict TLS, without connecting', () => {
  for (const purpose of ['staging', 'recovery']) {
    const [plan, observed] = fixture(purpose);
    const pins = checkNetwork(plan, observed);
    const env = {
      ...pins, NODE_ENV: 'production', TROVAN_DEPLOYMENT_ENV: 'staging',
      DATABASE_URL: pins.TROVAN_STAGING_DB_EXPECTED_TARGET.replace('@', ':synthetic@') + '?sslmode=verify-full',
    };
    assert.equal(readConfig(env).phase, 'bootstrap');
    const transport = migrationTransport(env);
    const client = new Client({ connectionString: transport.url, ssl: transport.ssl });
    assert.equal(client.host, plan.host);
    assert.equal(client.port, 5432);
    assert.equal(client.database, plan.database);
    assert.equal(client.user, plan.role);
    assert.equal(client.ssl.rejectUnauthorized, true);
    assert.throws(() => readConfig({ ...env, DATABASE_URL: env.DATABASE_URL.replace(plan.host, 'other.invalid') }), /TARGET_REJECTED/);
    assert.throws(() => readConfig({ ...env, DB_SSL_ALLOW_SELF_SIGNED: 'true' }), /UNSAFE_FLAGS/);
  }
});

test('rejects internal, mismatched or unapproved networks even if the inputs agree', () => {
  const [plan, actual] = fixture();
  for (const patch of [
    { host: 'dpg-id' }, { host: 'dpg-id.ohio-postgres.render.com.invalid' },
    { region: 'oregon' }, { database: 'trovan_recovery' }, { workspace: 'tea-live' },
    { role: 'name:secret' }, { host: 'dpg-id.other.ohio-postgres.render.com' },
  ]) assert.throws(() => checkNetwork({ ...plan, ...patch }, { ...actual, ...patch }), /NETWORK_/);
  for (const outbound of [[], ['0.0.0.0/0'], ['::/0'], ['10.0.0.0/24'], ['192.0.2.1/24'], ['192.0.2.1/32','192.0.2.1/32']]) {
    assert.throws(() => checkNetwork({ ...plan, outbound }, { ...actual, outbound, ipAllowList: outbound }), /NETWORK_/);
  }
  assert.throws(() => checkNetwork({ ...plan, excludedHosts: [plan.host] }, actual), /ISOLATION/);
});

test('rejects extra or missing ranges, unknown settings, changed pins and wrong port', () => {
  const [plan, actual] = fixture();
  for (const patch of [
    { outbound: ['192.0.2.0/24'] }, { ipAllowList: [...actual.ipAllowList, '203.0.113.1/32'] },
    { port: 6432 }, { service: 'srv-other' }, { workspace: 'tea-other' }, { host: 'wrong.invalid' },
    { privateService: false }, { storageAutoscaling: true }, { password: 'never-print' },
  ]) assert.throws(() => checkNetwork(plan, { ...actual, ...patch }), /NETWORK_/);
});

test('CLI is closed without evidence and does not echo invalid input', () => {
  const cli = fileURLToPath(new URL('./check-staging-db-network.mjs', import.meta.url));
  for (const args of [[], ['never-print', 'never-print']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^NETWORK_(INPUTS|INPUT_REJECTED)\n$/);
    assert.equal(result.stdout, '');
  }
});
