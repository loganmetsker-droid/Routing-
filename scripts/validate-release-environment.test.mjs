import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  commonReleaseEnvironmentNames,
  formatGitHubError,
  productionReleaseEnvironmentNames,
  stagingReleaseEnvironmentNames,
  validateReleaseEnvironment,
} from './validate-release-environment.mjs';

const configuredEnvironment = (names) =>
  Object.fromEntries(names.map((name) => [name, `configured-${name}`]));

test('the name inventory accounts for every protected workflow input and keeps staging out of production', () => {
  const yaml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const referenced = new Set([...yaml.matchAll(/\b(?:vars|secrets)\.([A-Z][A-Z0-9_]+)/g)].map(match => match[1]));
  const listed = [...commonReleaseEnvironmentNames, ...stagingReleaseEnvironmentNames,
    ...productionReleaseEnvironmentNames, 'TROVAN_STAGING_INITIAL_ACTIVATION_SHA', 'WEBSOCKET_URL'];
  assert.equal(new Set(listed).size, listed.length, 'each input needs exactly one classification');
  assert.deepEqual(new Set(listed), referenced);
  for (const key of ['STAGING_OPERATOR_AUTH_TOKEN', 'STAGING_LEAD_VERIFIED_INBOX',
    'TROVAN_STAGING_STAFF_ACCESS_SESSION', 'TROVAN_ALLOW_STAGING_PERSISTENCE_WRITES']) {
    assert.ok(validateReleaseEnvironment('staging', {}).missing.includes(key));
    assert.ok(!validateReleaseEnvironment('production', {}).missing.includes(key));
  }
});

test('the socket override is optional but the API origin, Staff origin and maps key are not', () => {
  for (const target of ['staging', 'production']) {
    const missing = validateReleaseEnvironment(target, { WEBSOCKET_URL: 'https://socket.example.test' }).missing;
    for (const key of ['BACKEND_URL', 'STAFF_FRONTEND_URL', 'ESRI_BASEMAP_BROWSER_KEY']) assert.ok(missing.includes(key));
    assert.ok(!validateReleaseEnvironment(target, {}).missing.includes('WEBSOCKET_URL'));
  }
});

test('accepts a complete staging release environment without returning values', () => {
  const environment = configuredEnvironment([
    ...commonReleaseEnvironmentNames,
    ...stagingReleaseEnvironmentNames,
  ]);
  environment.RENDER_API_KEY = 'super-secret-render-value';

  const result = validateReleaseEnvironment('staging', environment);

  assert.deepEqual(result, {
    ok: true,
    target: 'staging',
    missing: [],
    issues: [],
  });
  assert.doesNotMatch(JSON.stringify(result), /super-secret-render-value/);
});

test('reports only missing staging names in stable order', () => {
  const environment = configuredEnvironment([
    ...commonReleaseEnvironmentNames,
    ...stagingReleaseEnvironmentNames,
  ]);
  delete environment.CLOUDFLARE_API_TOKEN;
  environment.RENDER_ROUTING_SERVICE_ID = '   ';
  delete environment.STAGING_SECOND_ORG_AUTH_TOKEN;

  const result = validateReleaseEnvironment('staging', environment);

  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, [
    'CLOUDFLARE_API_TOKEN',
    'RENDER_ROUTING_SERVICE_ID',
    'STAGING_SECOND_ORG_AUTH_TOKEN',
  ]);
});

test('production requires common deployment inputs and current launch evidence', () => {
  const environment = configuredEnvironment([
    ...commonReleaseEnvironmentNames,
    ...productionReleaseEnvironmentNames,
  ]);
  assert.equal(validateReleaseEnvironment('production', environment).ok, true);

  delete environment.LAUNCH_GATE_EVIDENCE_JSON;
  assert.deepEqual(
    validateReleaseEnvironment('production', environment).missing,
    ['LAUNCH_GATE_EVIDENCE_JSON'],
  );
});

test('rejects an unknown release target', () => {
  assert.deepEqual(validateReleaseEnvironment('preview', {}), {
    ok: false,
    target: 'preview',
    missing: [],
    issues: ['DEPLOY_TARGET must be staging or production'],
  });
});

test('formats a GitHub annotation with names but no configured values', () => {
  const result = validateReleaseEnvironment('staging', {
    CLOUDFLARE_API_TOKEN: 'never-print-this-secret',
  });
  const annotation = formatGitHubError(result);

  assert.match(annotation, /^::error title=Release environment preflight failed::Missing names: /);
  assert.match(annotation, /BACKEND_URL/);
  assert.doesNotMatch(annotation, /never-print-this-secret/);
});
