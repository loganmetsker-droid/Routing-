import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertStaffBuildPolicy } from './staff-build-policy.mjs';

const backendUrl = 'https://staging-api.example.test';
const baseEnv = { VITE_REST_API_URL: backendUrl };

test('an alternate build mode cannot bypass Staff release restrictions', () => {
  for (const mode of ['development', 'preview', 'staging', 'staff-staging-typo']) {
    assert.throws(() => assertStaffBuildPolicy({ mode, command: 'build', env: {
      ...baseEnv, VITE_STAFF_SUPPORT_UI_ENABLED: 'true', VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'true',
    } }), /build mode/);
  }
});

test('Staff workspace is a development fixture, never a deployable build or hosted API client', () => {
  const fixture = {
    VITE_REST_API_URL: 'https://api.example.invalid',
    VITE_STAFF_WORKSPACE_FIXTURE: 'true',
    VITE_STAFF_SUPPORT_UI_ENABLED: 'true',
    VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'true',
  };
  const local = { mode: 'development', command: 'serve', env: fixture };
  assert.doesNotThrow(() => assertStaffBuildPolicy(local));
  for (const unsupported of [
    { command: 'build' }, { mode: 'production' }, { mode: 'staff-staging' },
    { env: { ...fixture, ...baseEnv } },
    { env: { ...fixture, VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'false' } },
  ]) {
    assert.throws(() => assertStaffBuildPolicy({ ...local, ...unsupported }), /cannot be built/);
  }
});

test('staging staff builds may show support reads, but never support writes or preview data', () => {
  assert.doesNotThrow(() => assertStaffBuildPolicy({
    mode: 'staff-staging',
    env: { ...baseEnv, VITE_STAFF_SUPPORT_UI_ENABLED: 'true', VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'false' },
  }));
  assert.throws(() => assertStaffBuildPolicy({
    mode: 'staff-staging', env: { ...baseEnv, VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'true' },
  }), /support writes/i);
  assert.throws(() => assertStaffBuildPolicy({ mode: 'staff-staging', env: {} }), /VITE_REST_API_URL/);
  for (const flag of ['VITE_AUTH_BYPASS', 'VITE_MOCK_PREVIEW']) {
    assert.throws(() => assertStaffBuildPolicy({
      mode: 'staff-staging', env: { ...baseEnv, [flag]: 'true' },
    }), /preview authentication or data/i);
  }
});

test('production staff builds reject both unfinished support surfaces', () => {
  assert.doesNotThrow(() => assertStaffBuildPolicy({
    mode: 'production', env: { ...baseEnv, VITE_STAFF_SUPPORT_UI_ENABLED: 'false', VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'false' },
  }));
  assert.throws(() => assertStaffBuildPolicy({
    mode: 'production', env: { ...baseEnv, VITE_STAFF_SUPPORT_UI_ENABLED: 'true' },
  }), /support UI/i);
  assert.throws(() => assertStaffBuildPolicy({
    mode: 'production', env: { ...baseEnv, VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'true' },
  }), /support writes/i);
  assert.throws(() => assertStaffBuildPolicy({ mode: 'production', env: {} }), /VITE_REST_API_URL/);
});

test('immutable release workflow builds staging support UI only on its protected staging path', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const step = (name) => {
    const marker = `      - name: ${name}\n`;
    const start = workflow.indexOf(marker);
    assert.ok(start >= 0, `${name} must exist`);
    const end = workflow.indexOf('      - name: ', start + marker.length);
    return workflow.slice(start, end < 0 ? undefined : end);
  };
  const staging = step('Build exact staff staging frontend');
  assert.match(staging, /if: inputs\.target == 'staging'/);
  assert.match(staging, /VITE_STAFF_SUPPORT_UI_ENABLED: 'true'/);
  assert.match(staging, /VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'false'/);
  assert.match(staging, /--mode staff-staging/);
  const production = step('Build exact staff production frontend');
  assert.match(production, /if: inputs\.target == 'production'/);
  assert.match(production, /VITE_STAFF_SUPPORT_UI_ENABLED: 'false'/);
  assert.match(production, /VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'false'/);
  assert.doesNotMatch(production, /--mode staff-staging/);
});
