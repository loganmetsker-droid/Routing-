import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertP0Target } from './p0-target.mjs';

const valid = {
  TROVAN6_TEST_DATABASE_URL: 'postgresql://postgres:test-only@127.0.0.1:55432/trovan6_audit_p0',
  DATABASE_URL: 'postgresql://postgres:test-only@127.0.0.1:55432/trovan6_audit_p0',
  DATABASE_HOST: '127.0.0.1', DATABASE_PORT: '55432', DATABASE_NAME: 'trovan6_audit_p0',
  DATABASE_USER: 'postgres', DATABASE_PASSWORD: 'test-only', REDIS_URL: 'redis://127.0.0.1:56379',
  TROVAN6_TEST_ROUTING_SERVICE_URL: 'http://127.0.0.1:58000',
  ROUTING_SERVICE_URL: 'http://127.0.0.1:58000',
  ROUTING_SERVICE_INTERNAL_TOKEN: 'trovan6_p0_only_optimizer_token',
  NODE_ENV: 'test', AUTH_SESSION_ENFORCEMENT: 'true', ENABLE_SCHEDULER: '0',
};
test('accepts a coherent isolated test target', () => assert.doesNotThrow(() => assertP0Target(valid)));
for (const [key, value] of Object.entries({
  DATABASE_URL: 'postgresql://remote.test/production', DATABASE_HOST: 'remote.test', DATABASE_PORT: '5432',
  DATABASE_NAME: 'production', DATABASE_USER: 'another', DATABASE_PASSWORD: 'another',
  REDIS_URL: 'redis://remote.test:6379', NODE_ENV: 'production', AUTH_SESSION_ENFORCEMENT: 'false', ENABLE_SCHEDULER: '1',
  ROUTING_SERVICE_URL: 'http://remote.test:8000',
  ROUTING_SERVICE_INTERNAL_TOKEN: '',
})) {
  test(`rejects conflicting ${key} before database initialization`, () => assert.throws(() => assertP0Target({ ...valid, [key]: value })));
}
test('rejects lookalike audit names, non-local hosts and URL override parameters', () => {
  for (const url of ['postgresql://remote.test:5432/trovan6_audit_p0', 'postgresql://127.0.0.1:5432/production?label=trovan6_audit_p0', 'postgresql://127.0.0.1:5432/trovan6_audit_p0?host=remote.test']) {
    assert.throws(() => assertP0Target({ ...valid, TROVAN6_TEST_DATABASE_URL: url, DATABASE_URL: url }));
  }
});
test('rejects a remote, ambiguous, or mismatched optimizer before database initialization', () => {
  for (const optimizer of [
    'http://remote.test:8000', 'http://localhost:8000', 'https://127.0.0.1:8000',
    'http://user:pass@127.0.0.1:8000', 'http://127.0.0.1:8000?host=remote.test',
    'http://127.0.0.1:8000/optimize', 'http://127.0.0.1:0',
  ]) {
    assert.throws(() => assertP0Target({
      ...valid, TROVAN6_TEST_ROUTING_SERVICE_URL: optimizer, ROUTING_SERVICE_URL: optimizer,
    }), optimizer);
  }
  assert.throws(() => assertP0Target({ ...valid, TROVAN6_TEST_ROUTING_SERVICE_URL: undefined }));
});
test('CI invokes the same executable lane used locally', () => {
  const workflow = readFileSync(resolve(import.meta.dirname, '../.github/workflows/ci-cd.yml'), 'utf8');
  assert.match(workflow, /name: Verify isolated real persistence and tenant boundary\s+run: npm run test:integration:p0/);
});
