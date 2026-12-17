import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';
import { verifyStagingFrontendIngress } from './staging-frontend-ingress.mjs';

const stage = {
  TROVAN_RELEASE_TARGET: 'staging',
  FRONTEND_URL: 'https://customer-stage.trytrovan.com',
  STAFF_FRONTEND_URL: 'https://staff-stage.trytrovan.com',
  TROVAN_STAGING_ACCESS_CLIENT_SECRET: 'fixture-secret-never-sent',
  TROVAN_STAGING_ACCESS_CLIENT_ID: 'fixture-id-never-sent',
};

for (const [file, host] of [
  ['wrangler.customer.toml', 'customer-stage.trytrovan.com'],
  ['wrangler.staff.toml', 'staff-stage.trytrovan.com'],
]) {
  test(`${file} staging serves only its dedicated custom hostname, without developer or preview URLs`, () => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const stage = text.match(/^\[env\.staging\]\s*\n([^\[]+)/m)?.[1];
    assert.match(stage || '', /^workers_dev\s*=\s*false$/m);
    assert.match(stage || '', /^preview_urls\s*=\s*false$/m);
    const stageRoutes = [...text.matchAll(/^\[\[env\.staging\.routes\]\]\s*\n([^\[]+)/gm)];
    assert.equal(stageRoutes.length, 1);
    assert.deepEqual(stageRoutes[0][1].trim().split('\n'), [`pattern = "${host}"`, 'custom_domain = true']);
  });
}

test('staging preflight proves that both roots, the lead endpoints and staff login deny anonymous requests', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(String(url));
    assert.equal(init.redirect, 'manual');
    assert.notEqual(init.method, 'POST');
    assert.deepEqual([...new Headers(init.headers)], []);
    return new Response(null, { status: 302, headers: {
      Location: 'https://test-team.cloudflareaccess.com/cdn-cgi/access/login/synthetic',
    } });
  };
  assert.deepEqual(await verifyStagingFrontendIngress(stage, { fetchImpl }), { ok: true, anonymousDenials: 5 });
  assert.deepEqual(requests, [
    'https://customer-stage.trytrovan.com/',
    'https://customer-stage.trytrovan.com/api/marketing-leads',
    'https://customer-stage.trytrovan.com/api/marketing-leads/health',
    'https://staff-stage.trytrovan.com/',
    'https://staff-stage.trytrovan.com/login',
  ]);
});

test('fails if even one path is public, redirects outside Access, or cannot be reached', async () => {
  for (const unexpected of [
    () => Response.json({ status: 'ready' }),
    () => new Response(null, { status: 302, headers: { Location: 'https://example.test/login' } }),
    () => { throw new Error('fixture DNS failure'); },
  ]) {
    await assert.rejects(verifyStagingFrontendIngress(stage, {
      fetchImpl: async (url) => url.pathname === '/api/marketing-leads/health'
        ? unexpected() : new Response(null, { status: 403 }),
    }), /FRONTEND_URL \/api\/marketing-leads\/health did not prove anonymous denial/);
  }
});

test('wrong, shared, production or alternate Worker hosts fail before sending a request', async () => {
  for (const overrides of [
    { TROVAN_RELEASE_TARGET: 'production' },
    { FRONTEND_URL: 'https://trytrovan.com' },
    { STAFF_FRONTEND_URL: stage.FRONTEND_URL },
    { FRONTEND_URL: 'https://trytrovan-staging.account.workers.dev' },
    { STAFF_FRONTEND_URL: `${stage.STAFF_FRONTEND_URL}/login` },
  ]) {
    let requests = 0;
    await assert.rejects(verifyStagingFrontendIngress({ ...stage, ...overrides }, {
      fetchImpl: async () => { requests += 1; return new Response(null, { status: 403 }); },
    }), /staging release target|dedicated staging Worker custom hostname/);
    assert.equal(requests, 0);
  }
});

test('protected preflight runs before any provider deployment and not on production', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.promote.steps;
  const preflight = steps.findIndex(({ run }) => run?.includes('node scripts/staging-frontend-ingress.mjs'));
  assert.notEqual(preflight, -1);
  assert.equal(steps[preflight].if, "inputs.target == 'staging'");
  assert.equal(steps[preflight]['continue-on-error'], undefined);
  assert.equal(steps[preflight].env.FRONTEND_URL, '${{ vars.FRONTEND_URL }}');
  assert.equal(steps[preflight].env.STAFF_FRONTEND_URL, '${{ vars.STAFF_FRONTEND_URL }}');
  for (const name of ['Deploy Render services at exact SHA', 'Deploy customer Cloudflare assets', 'Deploy staff Cloudflare assets']) {
    assert.ok(preflight < steps.findIndex((step) => step.name === name));
  }
});
