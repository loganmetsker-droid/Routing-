import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { load } from 'js-yaml';

const root = fileURLToPath(new URL('../', import.meta.url));
const api = 'https://api.stage.example.test';
const release = 'a'.repeat(40);
const legacy = 'https://legacy.example.test';
const browserKey = 'AAPK' + 'synthetic_browser-only.offline-'.repeat(3);
const customer = {
  VITE_REST_API_URL: api, VITE_API_URL: api, VITE_WS_URL: api,
  VITE_WS_WITH_CREDENTIALS: 'true', VITE_ENABLE_SOCKETS: 'true',
  VITE_API_TIMEOUT_MS: '8000', VITE_RELEASE_SHA: release,
  VITE_ESRI_BASEMAP_BROWSER_KEY: browserKey,
};
const staff = {
  VITE_REST_API_URL: api, VITE_RELEASE_SHA: release,
  VITE_AUTH_BYPASS: 'false', VITE_MOCK_PREVIEW: 'false',
  VITE_STAFF_SUPPORT_UI_ENABLED: 'true', VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'false',
};
const productionCustomer = {
  ...customer, VITE_WS_URL: 'wss://socket.example.test', VITE_WS_WITH_CREDENTIALS: 'false',
  VITE_ESRI_BASEMAP_BROWSER_KEY: browserKey.replace('AAPK', 'AAPTK'),
};
const productionStaff = { ...staff, VITE_STAFF_SUPPORT_UI_ENABLED: 'false' };

function resolveBuild(t, mode, inputs) {
  const fixture = mkdtempSync(join(tmpdir(), 'trovan-build-env-'));
  t.after(() => rmSync(fixture, { force: true, recursive: true }));
  const frontend = join(fixture, 'frontend');
  mkdirSync(join(frontend, 'staff'), { recursive: true });
  mkdirSync(join(fixture, 'scripts'));
  symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');
  const config = mode.startsWith('staff-') ? 'vite.staff.config.ts' : 'vite.config.ts';
  copyFileSync(join(root, 'frontend', config), join(frontend, config));
  for (const path of ['scripts/staff-build-policy.mjs', 'frontend/staging-build-env.mjs']) {
    try { copyFileSync(join(root, path), join(fixture, path)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  writeFileSync(join(frontend, 'package.json'), '{"type":"module"}');
  writeFileSync(join(frontend, '.env'), `VITE_GRAPHQL_URL=${legacy}/graphql\nVITE_REST_API_URL=${legacy}\n`);
  writeFileSync(join(frontend, '.env.production'), `VITE_PRODUCTION_DOTENV_SENTINEL=${legacy}\n`);
  writeFileSync(join(frontend, `.env.${mode}.local`), `VITE_WS_URL=${legacy}\n`);
  const outcome = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { resolveConfig } from 'vite';
    try {
      const config = await resolveConfig({ configFile: process.argv[1], mode: process.argv[2] }, 'build', 'production', 'production');
      console.log(JSON.stringify({ env: config.env, sourcemap: config.build.sourcemap }));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  `, config, mode], { cwd: frontend, encoding: 'utf8', env: { PATH: process.env.PATH, ...inputs }, timeout: 30_000 });
  assert.ifError(outcome.error);
  return outcome;
}

test('protected customer and staff builds take only explicit inputs and never inherit dotenv', (t) => {
  for (const [mode, inputs] of [
    ['staging', customer], ['staff-staging', staff],
    ['release-production', productionCustomer], ['staff-release-production', productionStaff],
  ]) {
    const result = resolveBuild(t, mode, inputs);
    assert.equal(result.status, 0, result.stderr);
    const { env, sourcemap } = JSON.parse(result.stdout);
    assert.equal(env.PROD, true);
    const exposed = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('VITE_')));
    assert.deepEqual(exposed, inputs);
    assert.equal(sourcemap, false);
  }
});

test('protected maps require a browser key and never expose it to staff or error logs', (t) => {
  for (const [mode, inputs] of [['staging', customer], ['release-production', productionCustomer]]) {
    const { VITE_ESRI_BASEMAP_BROWSER_KEY: _omit, ...withoutKey } = inputs;
    for (const key of [undefined, '', '   ', 'replace-me', browserKey.slice(4), 'Bearer ' + browserKey,
      legacy + '/' + browserKey, browserKey + '\n']) {
      const result = resolveBuild(t, mode, key === undefined ? withoutKey : { ...inputs, VITE_ESRI_BASEMAP_BROWSER_KEY: key });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /VITE_ESRI_BASEMAP_BROWSER_KEY/);
      assert.doesNotMatch(result.stderr, /synthetic_browser-only|legacy\.example\.test|replace-me/);
    }
  }
  for (const [mode, inputs] of [['staff-staging', staff], ['staff-release-production', productionStaff]]) {
    const result = resolveBuild(t, mode, { ...inputs, VITE_ESRI_BASEMAP_BROWSER_KEY: browserKey });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unexpected VITE_/);
    assert.doesNotMatch(result.stderr, /synthetic_browser-only/);
  }
});

test('protected production refuses missing or unsafe origins and rejects preview or extra inputs', (t) => {
  const { VITE_REST_API_URL: _unused, ...withoutRest } = productionCustomer;
  for (const [mode, inputs, expected] of [
    ['release-production', withoutRest, /VITE_REST_API_URL/],
    ['release-production', { ...productionCustomer, VITE_API_URL: legacy }, /VITE_API_URL/],
    ['release-production', { ...productionCustomer, VITE_WS_URL: 'ws://socket.example.test' }, /VITE_WS_URL/],
    ['release-production', { ...productionCustomer, VITE_WS_URL: `${legacy}/private` }, /VITE_WS_URL/],
    ['release-production', { ...productionCustomer, VITE_WS_WITH_CREDENTIALS: 'true' }, /non-credentialed browser sockets/],
    ['release-production', { ...productionCustomer, VITE_RELEASE_SHA: 'abcdef0' }, /VITE_RELEASE_SHA/],
    ['release-production', { ...productionCustomer, VITE_GRAPHQL_URL: legacy }, /VITE_GRAPHQL_URL/],
    ['release-production', { ...productionCustomer, VITE_ENABLE_PRODUCTION_SOURCEMAPS: 'true' }, /unexpected VITE_/],
    ['release-production', { ...productionCustomer, VITE_AUTH_BYPASS: 'true' }, /unexpected VITE_/],
    ['staff-release-production', { ...productionStaff, VITE_REST_API_URL: `https://not-for-log@${new URL(legacy).hostname}` }, /VITE_REST_API_URL/],
    ['staff-release-production', { ...productionStaff, VITE_STAFF_SUPPORT_UI_ENABLED: 'true' }, /support UI/],
    ['staff-release-production', { ...productionStaff, VITE_STAFF_SUPPORT_WRITES_UI_ENABLED: 'true' }, /support writes/],
  ]) {
    const result = resolveBuild(t, mode, inputs);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /legacy\.example\.test|not-for-log/);
  }
});

test('stage builds reject missing or mismatched endpoints and unknown public inputs without logging values', (t) => {
  for (const [mode, inputs, expected] of [
    ['staging', { ...customer, VITE_API_URL: '' }, /VITE_API_URL/],
    ['staging', { ...customer, VITE_WS_URL: legacy }, /VITE_WS_URL/],
    ['staging', { ...customer, VITE_REST_API_URL: `https://not-for-log@${new URL(legacy).hostname}` }, /VITE_REST_API_URL/],
    ['staff-staging', { ...staff, VITE_REST_API_URL: '' }, /VITE_REST_API_URL/],
    ['staff-staging', { ...staff, VITE_AUTH_BYPASS: 'true' }, /preview authentication/],
    ['staging', { ...customer, VITE_GRAPHQL_URL: legacy }, /VITE_GRAPHQL_URL/],
  ]) {
    const result = resolveBuild(t, mode, inputs);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /legacy\.example\.test|not-for-log/);
  }
});

test('release selects isolated modes before any provider deploy', () => {
  const { jobs } = load(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8'));
  const steps = jobs.promote.steps;
  const customer = steps.find((step) => step.name === 'Build exact frontend');
  const staff = steps.find((step) => step.name === 'Build exact staff staging frontend');
  const staffProd = steps.find((step) => step.name === 'Build exact staff production frontend');
  assert.equal(jobs.promote.environment, '${{ inputs.target }}');
  assert.equal(customer.env.VITE_ESRI_BASEMAP_BROWSER_KEY, '${{ secrets.ESRI_BASEMAP_BROWSER_KEY }}');
  assert.deepEqual(steps.filter((step) => step.env?.VITE_ESRI_BASEMAP_BROWSER_KEY), [customer]);
  assert.equal(customer.env.TROVAN_FRONTEND_BUILD_MODE, "${{ inputs.target == 'staging' && 'staging' || 'release-production' }}");
  assert.equal(customer.env.VITE_WS_URL, "${{ inputs.target == 'staging' && vars.BACKEND_URL || vars.WEBSOCKET_URL || vars.BACKEND_URL }}");
  assert.match(customer.run, /--mode "\$TROVAN_FRONTEND_BUILD_MODE"/);
  assert.equal(staff.if, "inputs.target == 'staging'");
  assert.match(staff.run, /--mode staff-staging/);
  assert.equal(staffProd.if, "inputs.target == 'production'");
  assert.match(staffProd.run, /--mode staff-release-production/);
  assert.equal(customer.env.VITE_REST_API_URL, staff.env.VITE_REST_API_URL);
  assert.equal(customer.env.VITE_REST_API_URL, staffProd.env.VITE_REST_API_URL);
  for (const deploy of ['Deploy Render services at exact SHA', 'Deploy customer Cloudflare assets', 'Deploy staff Cloudflare assets']) {
    const index = steps.findIndex((step) => step.name === deploy);
    assert.ok(index > steps.indexOf(customer) && index > steps.indexOf(staff) && index > steps.indexOf(staffProd));
  }
});

test('normal production-mode customer build retains its existing dotenv behavior', (t) => {
  const result = resolveBuild(t, 'production', {});
  assert.equal(result.status, 0, result.stderr);
  const { env, sourcemap } = JSON.parse(result.stdout);
  assert.equal(env.VITE_REST_API_URL, legacy);
  assert.equal(env.VITE_GRAPHQL_URL, `${legacy}/graphql`);
  assert.equal(env.VITE_PRODUCTION_DOTENV_SENTINEL, legacy);
  assert.equal(sourcemap, false);
});
