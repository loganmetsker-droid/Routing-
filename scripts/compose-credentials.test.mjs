import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifests = [
  'docker-compose.yml',
  'infrastructure/docker/docker-compose.yml',
  'infrastructure/docker/docker-compose.dev.yml',
];
const redisManifests = [manifests[0], manifests[2]];
const postgresPassword = randomBytes(24).toString('hex');
const redisPassword = randomBytes(24).toString('hex');
const routingToken = randomBytes(24).toString('hex');
const jwtSecret = randomBytes(32).toString('hex');
const metricsToken = randomBytes(32).toString('hex');
const dockerAvailable = spawnSync('docker', ['compose', 'version'], {
  stdio: 'ignore',
}).status === 0;

function render(manifest, variables = {}) {
  const env = {
    PATH: process.env.PATH,
    ROUTING_SERVICE_INTERNAL_TOKEN: routingToken,
    JWT_SECRET: jwtSecret,
    METRICS_TOKEN: metricsToken,
    ...variables,
  };
  const result = spawnSync('docker', [
    'compose', '--env-file', '/dev/null', '-f', resolve(root, manifest),
    'config', '--format', 'json',
  ], { cwd: root, env, encoding: 'utf8' });
  return result;
}

function assertLoopbackOnly(service, name) {
  for (const port of service.ports ?? []) {
    assert.equal(port.host_ip, '127.0.0.1', `${name} must not publish a non-loopback port`);
  }
}

test('tracked Compose templates never include known database or Redis passwords', () => {
  for (const manifest of manifests) {
    const source = readFileSync(resolve(root, manifest), 'utf8');
    assert.ok(/POSTGRES_PASSWORD:\s*\$\{POSTGRES_PASSWORD:\?[^}]+\}/.test(source),
      `${manifest} must require a supplied PostgreSQL password`);
    assert.doesNotMatch(source, /POSTGRES_PASSWORD:\s*postgres\s*(?:\n|$)/);
    assert.doesNotMatch(source, /POSTGRES_PASSWORD:-postgres/);
  }
  for (const manifest of redisManifests) {
    const source = readFileSync(resolve(root, manifest), 'utf8');
    assert.ok(/REDIS_PASSWORD:\s*\$\{REDIS_PASSWORD:\?[^}]+\}/.test(source),
      `${manifest} must require a supplied Redis password`);
    assert.doesNotMatch(source, /REDIS_PASSWORD:-redis123/);
    assert.match(source, /ROUTING_SERVICE_INTERNAL_TOKEN:\s*\$\{ROUTING_SERVICE_INTERNAL_TOKEN:\?[^}]+\}/,
      `${manifest} must require a supplied optimizer token`);
  }
  const example = readFileSync(resolve(root, '.env.example'), 'utf8');
  assert.match(example, /^POSTGRES_PASSWORD=$/m);
  assert.match(example, /^REDIS_PASSWORD=$/m);
  assert.match(example, /^ROUTING_SERVICE_INTERNAL_TOKEN=$/m);
  const backendExample = readFileSync(resolve(root, 'backend/.env.example'), 'utf8');
  assert.match(backendExample, /^DATABASE_PASSWORD=$/m);
  assert.match(backendExample, /^REDIS_PASSWORD=$/m);
  for (const manifest of manifests.slice(0, 2)) {
    const source = readFileSync(resolve(root, manifest), 'utf8');
    assert.match(source, /JWT_SECRET:\s*\$\{JWT_SECRET:\?[^}]+\}/,
      `${manifest} must require an explicit JWT signing secret`);
    assert.doesNotMatch(source, /JWT_SECRET:\s*\$\{JWT_SECRET:-/,
      `${manifest} must not provide a JWT signing secret fallback`);
  }
});

test('backend Compose rendering fails without an explicit JWT secret', { skip: !dockerAvailable }, () => {
  for (const manifest of manifests.slice(0, 2)) {
    const result = render(manifest, {
      POSTGRES_PASSWORD: postgresPassword,
      REDIS_PASSWORD: redisPassword,
      JWT_SECRET: '',
    });
    assert.notEqual(result.status, 0, `${manifest} must reject an empty JWT secret`);
    assert.match(result.stderr, /JWT_SECRET/);
  }
});

test('Compose rendering fails without a routing-service token', { skip: !dockerAvailable }, () => {
  for (const manifest of redisManifests) {
    const result = render(manifest, { POSTGRES_PASSWORD: postgresPassword,
      REDIS_PASSWORD: redisPassword, ROUTING_SERVICE_INTERNAL_TOKEN: '' });
    assert.notEqual(result.status, 0, `${manifest} must reject an empty optimizer token`);
    assert.match(result.stderr, /ROUTING_SERVICE_INTERNAL_TOKEN/);
  }
});

test('Compose rendering fails without a database password in every manifest', { skip: !dockerAvailable }, () => {
  for (const manifest of manifests) {
    const result = render(manifest, { REDIS_PASSWORD: redisPassword });
    assert.notEqual(result.status, 0, `${manifest} must reject an absent PostgreSQL password`);
    assert.match(result.stderr, /POSTGRES_PASSWORD/);
    const empty = render(manifest, { POSTGRES_PASSWORD: '', REDIS_PASSWORD: redisPassword });
    assert.notEqual(empty.status, 0, `${manifest} must reject an empty PostgreSQL password`);
  }
});

test('Compose rendering fails without a Redis password where Redis is configured', { skip: !dockerAvailable }, () => {
  for (const manifest of redisManifests) {
    const result = render(manifest, { POSTGRES_PASSWORD: postgresPassword });
    assert.notEqual(result.status, 0, `${manifest} must reject an absent Redis password`);
    assert.match(result.stderr, /REDIS_PASSWORD/);
    const empty = render(manifest, { POSTGRES_PASSWORD: postgresPassword, REDIS_PASSWORD: '' });
    assert.notEqual(empty.status, 0, `${manifest} must reject an empty Redis password`);
  }
});

test('rendered database and Redis ports are loopback-only and credentials propagate', { skip: !dockerAvailable }, () => {
  for (const manifest of manifests) {
    const result = render(manifest, {
      POSTGRES_PASSWORD: postgresPassword,
      REDIS_PASSWORD: redisPassword,
    });
    assert.equal(result.status, 0, `${manifest}: ${result.stderr}`);
    const config = JSON.parse(result.stdout);
    assertLoopbackOnly(config.services.postgres, `${manifest} PostgreSQL`);
    assert.equal(config.services.postgres.ports.length, 1, `${manifest} must retain local database access`);
    assert.equal(config.services.postgres.environment.POSTGRES_PASSWORD, postgresPassword);
    assert.equal(config.services.postgres.environment.POSTGRES_HOST_AUTH_METHOD, 'scram-sha-256');

    if (config.services.redis) {
      assertLoopbackOnly(config.services.redis, `${manifest} Redis`);
      assert.equal(config.services.redis.ports.length, 1, `${manifest} must retain local Redis access`);
      assert.deepEqual(config.services.redis.command, ['redis-server', '--requirepass', redisPassword]);
      assert.equal(config.services.redis.environment.REDIS_PASSWORD, redisPassword);
      assert.match(config.services.redis.healthcheck.test[1], /REDISCLI_AUTH=.*redis-cli ping/);
    }
    if (manifest === manifests[0]) {
      assert.equal(config.services.backend.environment.DATABASE_PASSWORD, postgresPassword);
      assert.equal(config.services.backend.environment.REDIS_PASSWORD, redisPassword);
      assert.equal(config.services.backend.environment.ROUTING_SERVICE_INTERNAL_TOKEN, routingToken);
      assert.equal(config.services['routing-service'].environment.ROUTING_SERVICE_INTERNAL_TOKEN, routingToken);
      assertLoopbackOnly(config.services['routing-service'], 'root routing-service');
      assert.deepEqual(Object.keys(config.services['routing-service'].environment)
        .filter(key => key.startsWith('DATABASE_')), [],
      'the optimizer must not receive customer database credentials');
    } else if (manifest === manifests[1]) {
      assert.equal(config.services.backend.environment.DB_PASSWORD, postgresPassword);
    } else {
      assert.equal(config.services['routing-service'].environment.ROUTING_SERVICE_INTERNAL_TOKEN, routingToken);
      assertLoopbackOnly(config.services['routing-service'], 'development routing-service');
      assert.deepEqual(Object.keys(config.services['routing-service'].environment)
        .filter(key => key.startsWith('DATABASE_')), [],
      'the development optimizer must not receive customer database credentials');
    }
  }
});

test('routing-service Compose never receives database passwords, including URI punctuation', { skip: !dockerAvailable }, () => {
  const punctuationPassword = 'part/with@colon:percent%query?hash#';
  for (const manifest of redisManifests) {
    const result = render(manifest, {
      POSTGRES_PASSWORD: punctuationPassword,
      REDIS_PASSWORD: redisPassword,
    });
    assert.equal(result.status, 0, `${manifest}: ${result.stderr}`);
    const service = JSON.parse(result.stdout).services['routing-service'];
    assert.deepEqual(Object.keys(service.environment).filter(key => key.startsWith('DATABASE_')), []);
    assert.ok(!JSON.stringify(service.environment).includes(punctuationPassword));
  }
});

test('port overrides cannot turn local database or Redis publishing into wildcard binds', { skip: !dockerAvailable }, () => {
  const result = render(manifests[0], {
    POSTGRES_PASSWORD: postgresPassword,
    REDIS_PASSWORD: redisPassword,
    POSTGRES_PORT: '0.0.0.0:5432',
    REDIS_PORT: '0.0.0.0:6379',
    ROUTING_SERVICE_PORT: '0.0.0.0:8000',
  });
  assert.notEqual(result.status, 0);
});

test('an inherited trust-auth setting cannot disable password authentication', { skip: !dockerAvailable }, () => {
  for (const manifest of manifests) {
    const result = render(manifest, {
      POSTGRES_PASSWORD: postgresPassword,
      REDIS_PASSWORD: redisPassword,
      POSTGRES_HOST_AUTH_METHOD: 'trust',
    });
    assert.equal(result.status, 0, `${manifest}: ${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).services.postgres.environment.POSTGRES_HOST_AUTH_METHOD,
      'scram-sha-256');
  }
});
