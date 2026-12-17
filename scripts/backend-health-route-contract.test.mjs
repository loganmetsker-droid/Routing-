import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');

test('Render and release probes use the backend nested health routes', () => {
  const render = read('../render.yaml');
  const backendHealthPath = render.match(/name: trovan-backend[\s\S]*?healthCheckPath:\s*(\S+)/)?.[1];
  assert.equal(backendHealthPath, '/api/health/readiness');

  const stagingSmoke = read('./staging-smoke.mjs');
  assert.match(stagingSmoke, /`\$\{backendUrl\}\/api\/health\/readiness`/);
  assert.match(stagingSmoke, /`\$\{backendUrl\}\/api\/health\/runtime`/);

  const identityProbe = read('./verify-release-identity.mjs');
  assert.match(identityProbe, /fetchIdentity\('Backend', `\$\{backendUrl\}\/api\/health\/runtime`, releaseFetch, 'json'\)/);

  const launchSteps = read('./mvp-launch-next-step.mjs');
  assert.match(launchSteps, /\$STAGING_BACKEND_URL\/api\/health\/readiness/);

  const releaseWorkflow = read('../.github/workflows/release.yml');
  assert.match(releaseWorkflow, /node scripts\/verify-release-health\.mjs/);
  assert.match(read('./verify-release-health.mjs'), /new URL\('\/api\/health\/readiness', backend\)/);
  const productionMonitor = read('../.github/workflows/production-monitor.yml');
  assert.match(productionMonitor, /node scripts\/monitor-production-health\.mjs/);
  assert.match(read('./monitor-production-health.mjs'), /path: '\/api\/health\/readiness'/);
});
