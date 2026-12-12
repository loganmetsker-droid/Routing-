import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { readConfig, supervise } = require('../backend/start-stage.cjs');
const cli = fileURLToPath(new URL('../backend/start-stage.cjs', import.meta.url));
const configuredStage = {
  NODE_ENV: 'production', TROVAN_DEPLOYMENT_ENV: 'staging', PORT: '10000',
  TROVAN_STAGING_CALLBACK_ORIGIN: 'https://callbacks.stage.invalid',
  DATABASE_URL: 'postgresql://fixture:synthetic-db-secret@stage.invalid/trovan',
  TROVAN_STAGING_DB_EXPECTED_TARGET: 'postgresql://fixture@stage.invalid/trovan',
  TROVAN_STAGING_DB_EXPECTED_ROLE: 'fixture',
};

test('the default boot has no application or connector configuration even with a token present', () => {
  assert.deepEqual(readConfig({ ...configuredStage, TUNNEL_TOKEN: 'test-tunnel-token' }),
    { phase: 'bootstrap', port: 10000 });
});

test('serving requires explicit stage intent, a pinned TLS database, and a tunnel token', () => {
  const env = { ...configuredStage, TROVAN_STAGE_PHASE: 'serve', TUNNEL_TOKEN: 'fixture-token' };
  for (const [override, expected] of [
    [{ TROVAN_DEPLOYMENT_ENV: 'production' }, /STAGE_START_CONFIG_REJECTED/],
    [{ PORT: '0' }, /STAGE_START_CONFIG_REJECTED/],
    [{ TROVAN_STAGE_PHASE: 'migration' }, /STAGE_START_CONFIG_REJECTED/],
    [{ DATABASE_URL: env.DATABASE_URL.replace('stage.invalid', 'other.invalid') }, /STAGING_DB_TARGET_REJECTED/],
    [{ DATABASE_URL: env.DATABASE_URL + '?sslmode=disable' }, /STAGING_DB_TARGET_REJECTED/],
    [{ DB_SSL_ALLOW_SELF_SIGNED: 'true' }, /STAGE_START_UNSAFE_FLAGS/],
    [{ ALLOW_LOCAL_AUTH: 'true' }, /STAGE_START_UNSAFE_FLAGS/],
    [{ SELF_SERVE_BILLING_ENABLED: 'true' }, /STAGE_START_UNSAFE_FLAGS/],
    [{ SMS_NOTIFICATIONS_ENABLED: 'true' }, /STAGE_START_UNSAFE_FLAGS/],
    [{ TYPEORM_SYNCHRONIZE: 'true' }, /STAGE_START_UNSAFE_FLAGS/],
    [{ TUNNEL_TOKEN: '' }, /STAGE_CONNECTOR_TOKEN_MISSING/],
    [{ TROVAN_STAGING_CALLBACK_ORIGIN: '' }, /STAGE_CALLBACK_ORIGIN_REJECTED/],
    [{ PORT: '20242' }, /STAGE_CALLBACK_PORT_REJECTED/],
  ]) assert.throws(() => readConfig({ ...env, ...override }), expected);
});

test('start plans put the tunnel token only in the connector env and keep provider keys out of it', () => {
  const plan = readConfig({
    ...configuredStage, TROVAN_STAGE_PHASE: 'serve', TUNNEL_TOKEN: 'fixture-token',
    TUNNEL_TOKEN_FILE: '/untrusted', WORKOS_API_KEY: 'fixture-workos', POSTMARK_SERVER_TOKEN: 'fixture-postmark',
  });
  assert.deepEqual(plan.connectorEnv, { HOME: '/tmp', TUNNEL_TOKEN: 'fixture-token' });
  assert.deepEqual(plan.callbackEnv, {
    TROVAN_STAGING_CALLBACK_ORIGIN: configuredStage.TROVAN_STAGING_CALLBACK_ORIGIN, STAGE_API_LOOPBACK_PORT: '10000',
  });
  assert.equal(plan.apiEnv.DATABASE_URL, configuredStage.DATABASE_URL);
  assert.equal(plan.apiEnv.ALLOW_LOCAL_AUTH, 'false');
  assert.equal(plan.apiEnv.SELF_SERVE_BILLING_ENABLED, 'false');
  assert.equal(plan.apiEnv.SMS_NOTIFICATIONS_ENABLED, 'false');
  assert.equal(Object.keys(plan.apiEnv).some(key => key.startsWith('TUNNEL_')), false);
});

test('a bad CLI target fails before bootstrap and never logs the connection secret or migration output', () => {
  const launched = spawnSync(process.execPath, [cli], {
    env: { ...configuredStage, TROVAN_STAGING_DB_EXPECTED_TARGET: 'postgresql://fixture@wrong.invalid/trovan' },
    encoding: 'utf8', timeout: 8_000,
  });
  assert.equal(launched.status, 1);
  assert.equal(launched.stdout, '');
  assert.deepEqual(JSON.parse(launched.stderr), { ok: false, error: 'STAGING_DB_TARGET_REJECTED' });
});

function childrenFixture() {
  const signals = new EventEmitter();
  const children = [];
  const specs = [['api', ['arg'], { DB: 'synthetic' }], ['connector', [], { TOKEN: 'synthetic' }]];
  const result = supervise(specs, signals, (name, args, options) => {
    assert.equal(options.shell, false);
    assert.equal(options.stdio, 'inherit');
    const child = Object.assign(new EventEmitter(), { name, args, env: options.env, kills: [] });
    child.kill = signal => { child.kills.push(signal); queueMicrotask(() => child.emit('exit', 0)); };
    children.push(child);
    return child;
  });
  return { signals, children, result };
}

test('a failed or unexpectedly clean child exit stops its peer and fails the service', async () => {
  for (const event of ['exit', 'error']) {
    const { signals, children, result } = childrenFixture();
    children[0].emit(event, event === 'exit' ? 0 : new Error('spawn failed'));
    assert.equal(await result, 1);
    assert.deepEqual(children[1].kills, ['SIGTERM']);
    assert.equal(signals.listenerCount('SIGTERM'), 0);
  }
});

test('an operator stop waits for both children without reporting a serving failure', async () => {
  const { signals, children, result } = childrenFixture();
  signals.emit('SIGTERM');
  assert.equal(await result, 0);
  assert.deepEqual(children.map(child => child.kills), [['SIGTERM'], ['SIGTERM']]);
});
