import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';
import { deployRenderRelease, verifyRenderReleaseRuntime } from './render-release-gates.mjs';

test('both frontends wait for the exact Render deployments and the serving release', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.promote;
  const { steps } = job;
  const render = steps.find((step) => step.name === 'Deploy Render services at exact SHA');
  const ready = steps.find((step) => step.name === 'Verify Render readiness before deploying frontends');
  assert.ok(ready, 'a queued deployment cannot be treated as a serving release');
  assert.match(render.run, /render-release-gates\.mjs --deploy/);
  assert.match(ready.run, /render-release-gates\.mjs --verify-runtime/);
  assert.equal(render['continue-on-error'], undefined);
  assert.equal(ready['continue-on-error'], undefined);
  assert.equal(ready.env.RENDER_API_KEY, undefined);
  assert.equal(ready.env.FRONTEND_URL, '${{ vars.FRONTEND_URL }}');
  assert.equal(render.env.TROVAN_STAGING_ACCESS_CLIENT_SECRET, undefined);
  assert.equal(render.env.TROVAN_RELEASE_TARGET, '${{ inputs.target }}');
  assert.equal(render.env.TROVAN_STAGING_INITIAL_ACTIVATION, "${{ inputs.target == 'staging' && inputs.staging_mode == 'activate' }}");
  assert.equal(render.if, "steps.release_plan.outputs.deploy == 'true'");
  assert.equal(ready.if, render.if);
  assert.equal(render.env.RENDER_STAGING_WORKSPACE_ID, "${{ inputs.target == 'staging' && vars.RENDER_STAGING_WORKSPACE_ID || '' }}");
  assert.equal(job.concurrency['cancel-in-progress'], false);
  assert.match(job.concurrency.group, /inputs\.target/);
  const gate = steps.indexOf(ready);
  assert.ok(gate > steps.indexOf(render));
  for (const frontend of ['Deploy customer Cloudflare assets', 'Deploy staff Cloudflare assets']) {
    const deploy = steps.find((step) => step.name === frontend);
    assert.ok(gate < steps.indexOf(deploy));
    assert.equal(deploy.if, render.if);
  }
});

const sha = 'e'.repeat(40);
const routing = `srv-${'a'.repeat(20)}`;
const backend = `srv-${'b'.repeat(20)}`;
const routingDeploy = `dep-${'c'.repeat(20)}`;
const backendDeploy = `dep-${'d'.repeat(20)}`;
const renderKey = 'synthetic-render-api-key';
const renderEnv = {
  RELEASE_SHA: sha, RENDER_ROUTING_SERVICE_ID: routing, RENDER_BACKEND_SERVICE_ID: backend, RENDER_API_KEY: renderKey,
  TROVAN_RELEASE_TARGET: 'production',
};

function renderFixture({ observations = {}, trigger = {}, defaultStatus = 'live' } = {}) {
  const requests = [];
  const logs = [];
  let elapsed = 0;
  return {
    requests,
    logs,
    options: {
      intervalMs: 10,
      now: () => elapsed,
      wait: async (ms) => { elapsed += ms; },
      log: (value) => logs.push(value),
      fetchImpl: async (endpoint, init) => {
        const url = new URL(endpoint);
        const parts = url.pathname.split('/');
        const [, version, type, serviceId, resource, id] = parts;
        const expectedId = serviceId === routing ? routingDeploy : backendDeploy;
        assert.equal(url.origin, 'https://api.render.com');
        assert.deepEqual([version, type, resource], ['v1', 'services', 'deploys']);
        assert.ok([routing, backend].includes(serviceId));
        assert.equal(init.redirect, 'manual');
        const headers = new Headers(init.headers);
        assert.equal(headers.get('authorization'), `Bearer ${renderKey}`);
        assert.equal(headers.has('cf-access-client-secret'), false);
        requests.push([init.method || 'GET', serviceId, id]);
        if (init.method === 'POST') {
          assert.deepEqual(JSON.parse(init.body), { commitId: sha, clearCache: 'do_not_clear' });
          return trigger[serviceId]?.() ??
            Response.json({ id: expectedId, status: 'created', commit: { id: sha } }, { status: 201 });
        }
        assert.equal(id, expectedId);
        const observed = observations[serviceId]?.shift();
        return observed instanceof Response ? observed : Response.json({
          id: expectedId, commit: { id: sha }, status: defaultStatus, ...observed,
        });
      },
    },
  };
}

test('tracks the ID returned by each trigger, waiting for optimizer first and API migration next', async () => {
  const f = renderFixture({
    observations: {
      [routing]: [{ status: 'build_in_progress' }, { status: 'live' }],
      [backend]: [{ status: 'queued' }, { status: 'pre_deploy_in_progress' }, { status: 'live' }],
    },
  });
  assert.deepEqual(await deployRenderRelease(renderEnv, f.options), {
    ok: true, sha, deployIds: { optimizer: routingDeploy, backend: backendDeploy },
  });
  assert.deepEqual(f.requests, [
    ['POST', routing, undefined], ['GET', routing, routingDeploy], ['GET', routing, routingDeploy],
    ['POST', backend, undefined], ['GET', backend, backendDeploy], ['GET', backend, backendDeploy], ['GET', backend, backendDeploy],
  ]);
  assert.ok(f.logs.every((line) => !line.includes(renderKey)));
});

test('failed migration is terminal; it never repeats a trigger or reports the API live', async () => {
  const f = renderFixture({ observations: { [backend]: [{ status: 'pre_deploy_in_progress' }, { status: 'pre_deploy_failed' }] } });
  await assert.rejects(deployRenderRelease(renderEnv, f.options), /Render backend .*pre_deploy_failed/);
  assert.equal(f.requests.filter(([method]) => method === 'POST').length, 2);
  assert.equal(f.logs.some((line) => line.includes('backend') && line.includes('live')), false);
});

test('a failed, wrong, unknown or deactivated optimizer deploy prevents starting the API', async () => {
  for (const [row, error] of [
    [{ status: 'build_failed' }, /build_failed/],
    [{ status: 'canceled' }, /canceled/],
    [{ status: 'deactivated' }, /deactivated/],
    [{ status: 'undocumented' }, /unrecognized deploy status/],
    [{ id: backendDeploy }, /does not match the triggered deploy ID/],
    [{ commit: { id: 'f'.repeat(40) } }, /different commit/],
    [{ commit: null }, /no exact commit confirmation/],
  ]) {
    const f = renderFixture({ observations: { [routing]: [row] } });
    await assert.rejects(deployRenderRelease(renderEnv, f.options), error);
    assert.equal(f.requests.some(([, serviceId]) => serviceId === backend), false);
  }
});

test('untrackable queue response or redirect never triggers another deploy', async () => {
  for (const payload of [
    () => new Response(null, { status: 202 }),
    () => new Response(null, { status: 307, headers: { Location: 'https://not-render.example.test/' } }),
  ]) {
    const f = renderFixture({ trigger: { [routing]: payload } });
    await assert.rejects(deployRenderRelease(renderEnv, f.options), /inspect provider before retrying/);
    assert.deepEqual(f.requests, [['POST', routing, undefined]]);
  }
});

test('a tracked queue can become live, but a stuck queue expires without another trigger', async () => {
  const f = renderFixture({ defaultStatus: 'queued' });
  await assert.rejects(deployRenderRelease(renderEnv, { ...f.options, timeoutMs: 25 }), /wait timed out/);
  assert.deepEqual(f.requests, [
    ['POST', routing, undefined], ['GET', routing, routingDeploy], ['GET', routing, routingDeploy], ['GET', routing, routingDeploy],
  ]);
  const queued = renderFixture({
    trigger: { [routing]: () => Response.json({ id: routingDeploy, status: 'queued' }, { status: 202 }) },
  });
  assert.equal((await deployRenderRelease(renderEnv, queued.options)).ok, true);
});

test('refuses to write without an exact SHA, valid distinct targets or a Render key', async () => {
  for (const extra of [
    { RELEASE_SHA: 'short' }, { RENDER_BACKEND_SERVICE_ID: routing },
    { RENDER_ROUTING_SERVICE_ID: 'https://example.test' }, { RENDER_API_KEY: '' },
    { TROVAN_RELEASE_TARGET: '' },
  ]) {
    const f = renderFixture();
    await assert.rejects(deployRenderRelease({ ...renderEnv, ...extra }, f.options));
    assert.deepEqual(f.requests, []);
  }
});

const workspace = `tea-${'f'.repeat(20)}`;
const stageDeployEnv = { ...renderEnv, TROVAN_RELEASE_TARGET: 'staging', RENDER_STAGING_WORKSPACE_ID: workspace };
const approvalKey = 'TROVAN_STAGING_MIGRATION_APPROVED_SHA';
const stageSettings = {
  TROVAN_IMAGE_MODE: 'staging', TROVAN_STAGE_PHASE: 'serve',
  [approvalKey]: sha, TROVAN_STAGING_MIGRATION_SCHEMA_MODE: 'fresh',
};

function stagingConfigFixture({ overrides = {}, environment = {}, changeApprovalOnRecheck = false } = {}) {
  const f = renderFixture();
  const deployFetch = f.options.fetchImpl;
  let approvalReads = 0;
  f.options.fetchImpl = async (url, init) => {
    const path = new URL(url);
    const [, version, services, serviceId, resource, key] = path.pathname.split('/');
    if (resource === 'deploys') return deployFetch(url, init);
    const headers = new Headers(init.headers);
    assert.equal(path.origin, 'https://api.render.com');
    assert.deepEqual([version, services], ['v1', 'services']);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.method || 'GET', 'GET');
    assert.equal(headers.get('authorization'), `Bearer ${renderKey}`);
    assert.ok([backend, routing].includes(serviceId));
    f.requests.push(['GET', serviceId, key || 'service']);
    if (resource === undefined) {
      return Response.json({
        id: serviceId, ownerId: workspace, type: 'private_service', autoDeployTrigger: 'off',
        repo: 'https://github.com/example/routing',
        serviceDetails: {
          runtime: 'docker', envSpecificDetails: { dockerContext: '.', dockerfilePath: 'backend/Dockerfile.render',
            preDeployCommand: serviceId === backend ? 'node staging-migration.cjs --apply' : '' },
        },
        ...overrides[serviceId],
      });
    }
    assert.equal(resource, 'env-vars');
    assert.equal(serviceId, backend);
    assert.ok(Object.hasOwn(stageSettings, key), 'must never fetch DATABASE_URL or arbitrary secrets');
    const value = Object.hasOwn(environment, key) ? environment[key] : stageSettings[key];
    if (value instanceof Response) return value;
    if (key === approvalKey && ++approvalReads > 1 && changeApprovalOnRecheck) {
      return Response.json({ key, value: '0'.repeat(40) });
    }
    return Response.json({ key, value });
  };
  return f;
}

test('staging verifies the approved guarded migration configuration before either deploy and rechecks before API', async () => {
  const f = stagingConfigFixture();
  assert.deepEqual(await deployRenderRelease(stageDeployEnv, f.options), {
    ok: true, sha, deployIds: { optimizer: routingDeploy, backend: backendDeploy },
  });
  const firstPost = f.requests.findIndex(([method]) => method === 'POST');
  assert.equal(f.requests[firstPost][1], routing);
  const apiPost = f.requests.findIndex(([method, id]) => method === 'POST' && id === backend);
  const configChecks = [
    ['GET', backend, 'service'], ...Object.keys(stageSettings).map(key => ['GET', backend, key]),
  ];
  for (const check of [['GET', routing, 'service'], ...configChecks]) {
    assert.ok(f.requests.slice(0, firstPost).some(request => request.join() === check.join()), check.join());
  }
  for (const check of configChecks) {
    assert.ok(f.requests.slice(firstPost + 1, apiPost).some(request => request.join() === check.join()), check.join());
  }
});

test('wrong workspace, public exposure or unapproved migration settings stop both deployments', async () => {
  for (const [input, expected] of [
    [{ overrides: { [routing]: { ownerId: 'tea-wrong' } } }, /staging workspace/],
    [{ overrides: { [backend]: { type: 'web_service' } } }, /private service/],
    [{ overrides: { [backend]: { autoDeployTrigger: 'commit' } } }, /auto.deploy/],
    [{ overrides: { [routing]: { serviceDetails: {} } } }, /runtime command configuration/],
    [{ overrides: { [routing]: { serviceDetails: { runtime: 'docker',
      envSpecificDetails: { preDeployCommand: 'synthetic alternate hook' } } } } }, /unexpected pre-deploy/],
    [{ overrides: { [backend]: { serviceDetails: { runtime: 'docker', envSpecificDetails: {
      dockerContext: '.', dockerfilePath: 'backend/Dockerfile.render', preDeployCommand: 'node run-migration.js' } } } } }, /guarded pre-deploy/],
    [{ environment: { [approvalKey]: 'b'.repeat(40) } }, /APPROVED_SHA/],
    [{ environment: { TROVAN_STAGE_PHASE: 'bootstrap' } }, /STAGE_PHASE/],
    [{ environment: { TROVAN_IMAGE_MODE: 'standard' } }, /IMAGE_MODE/],
    [{ environment: { TROVAN_STAGING_MIGRATION_SCHEMA_MODE: 'unknown' } }, /SCHEMA_MODE/],
    [{ environment: { [approvalKey]: new Response('synthetic-private-provider-body', { status: 404 }) } }, /APPROVED_SHA.*404/],
  ]) {
    const f = stagingConfigFixture(input);
    await assert.rejects(deployRenderRelease(stageDeployEnv, f.options), error => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /synthetic-private-provider-body/);
      return true;
    });
    assert.equal(f.requests.some(([method]) => method === 'POST'), false);
  }
});

test('staging without an independently pinned workspace does not contact Render', async () => {
  const f = stagingConfigFixture();
  await assert.rejects(deployRenderRelease({ ...stageDeployEnv, RENDER_STAGING_WORKSPACE_ID: '' }, f.options),
    /RENDER_STAGING_WORKSPACE_ID/);
  assert.deepEqual(f.requests, []);
});

test('initial staging activation cannot upgrade an existing schema or target production', async () => {
  const initial = { ...stageDeployEnv, TROVAN_STAGING_INITIAL_ACTIVATION: 'true' };
  const upgrade = { environment: { TROVAN_STAGING_MIGRATION_SCHEMA_MODE: 'upgrade' } };
  const blocked = stagingConfigFixture(upgrade);
  await assert.rejects(deployRenderRelease(initial, blocked.options), /SCHEMA_MODE/);
  assert.equal(blocked.requests.some(([method]) => method === 'POST'), false);
  const production = stagingConfigFixture();
  await assert.rejects(deployRenderRelease({ ...initial, TROVAN_RELEASE_TARGET: 'production' }, production.options),
    /requires the staging release target/);
  assert.deepEqual(production.requests, []);
  const first = stagingConfigFixture();
  assert.equal((await deployRenderRelease(initial, first.options)).ok, true);
  const next = stagingConfigFixture(upgrade);
  assert.equal((await deployRenderRelease(stageDeployEnv, next.options)).ok, true);
});

test('a changed approval pin while the optimizer deploys never triggers the backend', async () => {
  const f = stagingConfigFixture({ changeApprovalOnRecheck: true });
  await assert.rejects(deployRenderRelease(stageDeployEnv, f.options), /APPROVED_SHA/);
  assert.deepEqual(f.requests.filter(([method]) => method === 'POST'), [['POST', routing, undefined]]);
});

const runtimeEnv = {
  RELEASE_SHA: sha,
  TROVAN_RELEASE_TARGET: 'staging',
  BACKEND_URL: 'https://api.stage.example.test',
  FRONTEND_URL: 'https://customer.stage.example.test',
  ROUTING_SERVICE_URL: 'https://optimizer.stage.example.test',
  TROVAN_STAGING_ACCESS_ORIGINS: 'https://api.stage.example.test,https://optimizer.stage.example.test',
  TROVAN_STAGING_ACCESS_CLIENT_ID: 'synthetic-access-id',
  TROVAN_STAGING_ACCESS_CLIENT_SECRET: 'synthetic-access-secret',
  RENDER_API_KEY: renderKey,
};

function runtimeFixture({ readinessStatus = 200, readinessBody = 'ok', runtimeSha = sha, optimizerSha = sha,
  backendError = null,
  configured = true, redirectUri = `${runtimeEnv.FRONTEND_URL}/auth/callback` } = {}) {
  const calls = [];
  return { calls, attempts: 1, fetchImpl: async (url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('cf-access-client-secret'), 'synthetic-access-secret');
    assert.equal(headers.has('authorization'), false);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.method, undefined);
    calls.push(String(url));
    if (url.pathname === '/api/health/readiness') {
      return Response.json({ data: { status: readinessBody }, error: backendError }, { status: readinessStatus });
    }
    if (url.pathname === '/api/health/runtime') {
      return Response.json({ data: { runtime: { release: { sha: runtimeSha } } }, error: backendError });
    }
    if (url.pathname === '/api/auth/config') {
      assert.equal(url.origin, runtimeEnv.BACKEND_URL);
      return Response.json({ auth: {
        enabled: configured, configured, localLoginAllowed: false, preferredProvider: 'workos',
        workos: { apiKeyConfigured: true, clientIdConfigured: true, redirectUri },
      } });
    }
    assert.equal(url.origin, runtimeEnv.ROUTING_SERVICE_URL);
    assert.equal(url.pathname, '/health');
    return Response.json({ status: 'healthy', releaseSha: optimizerSha });
  } };
}

test('proves authenticated serving readiness and both running SHAs without the Render management key', async () => {
  const f = runtimeFixture();
  assert.deepEqual(await verifyRenderReleaseRuntime(runtimeEnv, f), { ok: true, sha, probes: 4 });
  assert.deepEqual(f.calls, [
    `${runtimeEnv.BACKEND_URL}/api/health/readiness`,
    `${runtimeEnv.BACKEND_URL}/api/health/runtime`,
    `${runtimeEnv.ROUTING_SERVICE_URL}/health`,
    `${runtimeEnv.BACKEND_URL}/api/auth/config`,
  ]);
});

test('a 200 auth response cannot let either frontend deploy if WorkOS or its customer callback is wrong', async () => {
  await assert.rejects(verifyRenderReleaseRuntime(runtimeEnv, runtimeFixture({ configured: false })), /WorkOS.*enabled/);
  await assert.rejects(verifyRenderReleaseRuntime(runtimeEnv, runtimeFixture({ redirectUri: 'https://wrong.example.test/auth/callback' })),
    /callback.*reviewed customer origin/);
});

test('after live status, an old runtime, unhealthy readiness, or mismatched optimizer still gates frontends', async () => {
  for (const [input, expected] of [
    [{ readinessStatus: 503 }, /Backend readiness: HTTP 503/],
    [{ readinessBody: 'error' }, /Backend readiness: response did not prove/],
    [{ backendError: { code: 'UNAVAILABLE' } }, /Backend readiness: response did not prove/],
    [{ runtimeSha: 'f'.repeat(40) }, /Backend runtime: response did not prove/],
    [{ optimizerSha: 'f'.repeat(40) }, /Optimizer health: response did not prove/],
  ]) {
    await assert.rejects(verifyRenderReleaseRuntime(runtimeEnv, runtimeFixture(input)), expected);
  }
});
