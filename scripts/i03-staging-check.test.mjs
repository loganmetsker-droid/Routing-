import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import worker from '../workers/site.mjs';
import { checkI03Staging } from './i03-staging-check.mjs';

const sha = 'a'.repeat(40);
const website = 'https://customer-stage.trytrovan.com';
const staff = 'https://staff-stage.trytrovan.com';
const backend = 'https://api-stage.trytrovan.com';
const bridge = 'https://intake-bridge-stage.trytrovan.com';
const inbox = 'fixture-private@example.test';
const primary = '10000000-0000-4000-8000-000000000001';
const second = '10000000-0000-4000-8000-000000000002';
const internal = '10000000-0000-4000-8000-000000000003';
const env = {
  TROVAN_RELEASE_TARGET: 'staging', RELEASE_SHA: sha, I03_APPROVED_RELEASE_SHA: sha,
  STAGING_BACKEND_URL: backend, I03_APPROVED_BACKEND_ORIGIN: backend,
  TROVAN_STAGING_ACCESS_ORIGINS: [website, staff, backend].join(','),
  TROVAN_STAGING_ACCESS_CLIENT_ID: 'fixture-edge-client', TROVAN_STAGING_ACCESS_CLIENT_SECRET: 'fixture-edge-secret',
  STAGING_FIXTURE_PRIMARY_ORG_ID: primary, STAGING_FIXTURE_SECOND_ORG_ID: second, STAGING_FIXTURE_STAFF_ORG_ID: internal,
  STAGING_AUTH_TOKEN: 'primary-fixture-token', STAGING_SECOND_ORG_AUTH_TOKEN: 'second-fixture-token',
  STAGING_OPERATOR_AUTH_TOKEN: 'staff-fixture-token', I03_ALLOW_FIXTURE_SESSION_TOUCH: 'true',
  STAGING_LEAD_VERIFIED_INBOX: inbox,
};

function fixture({ miss = 'valid', wrongSha = false, publicEdge = false, inboxMismatch = false,
  duplicateSession = false } = {}) {
  const calls = [];
  const users = {
    'Bearer primary-fixture-token': { id: 'private-a', sessionId: 'private-session-a', organizationId: primary, roles: ['OWNER'] },
    'Bearer second-fixture-token': { id: 'private-b', sessionId: duplicateSession ? 'private-session-a' : 'private-session-b', organizationId: second, roles: ['ADMIN'] },
    'Bearer staff-fixture-token': { id: 'private-c', sessionId: 'private-session-c', organizationId: internal, roles: ['OWNER'] },
  };
  const transport = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'manual');
    const url = new URL(request.url);
    assert.ok([website, staff, backend, bridge].includes(url.origin));
    const edgeId = request.headers.get('CF-Access-Client-Id');
    const token = request.headers.get('Authorization');
    calls.push({ url, edgeId, token });
    assert.notEqual(request.headers.get('X-Trovan-I03-Inbox-Proof'), inbox);
    if (!edgeId) {
      assert.equal(token, null);
      return new Response(null, { status: publicEdge && url.origin === website ? 200 : 403 });
    }
    assert.notEqual(url.origin, bridge);
    assert.equal(request.headers.get('CF-Access-Client-Secret'), 'fixture-edge-secret');
    if (url.pathname === '/api/health/runtime') {
      return Response.json({ data: { runtime: { release: { sha: wrongSha ? 'b'.repeat(40) : sha } } } });
    }
    if (url.pathname === '/') {
      return new Response(`<meta name="trovan-release-sha" content="${sha}">`, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.origin === website) {
      assert.equal(token, null);
      return worker.fetch(request, {
        TROVAN_LEAD_INTAKE_ENV: 'staging', STAGING_LEAD_VERIFIED_INBOX: inbox,
        LEAD_INTAKE_EMAIL: inboxMismatch ? 'other@example.test' : inbox,
        LEAD_INTAKE_FROM_EMAIL: 'sender@example.test', POSTMARK_SERVER_TOKEN: 'stub',
        LEADS_DB: { prepare: () => assert.fail('I03 edge check must not touch storage') },
      });
    }
    if (url.pathname === '/api/auth/me') {
      return Response.json({ data: { user: { ...users[token], authProvider: 'workos' } } });
    }
    assert.match(url.pathname, /^\/api\/marketing-leads\/website\/[a-f0-9-]{36}$/);
    if (!token || token !== 'Bearer staff-fixture-token') return new Response(null, { status: token ? 403 : 401 });
    const receiptId = url.pathname.split('/').at(-1);
    const headers = miss === 'generic' ? {} : { 'X-Trovan-Website-Receipt-Miss': miss === 'valid' ? receiptId : primary };
    return Response.json({ error: { message: 'Website receipt not found.' } }, { status: 404, headers });
  };
  return { transport, calls };
}

test('manifest is staged only, private by configuration, and uses the website stage D1; SQL remains a non-runnable review draft', () => {
  const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
  const config = read('../wrangler.website-lead-bridge.staging.toml');
  const site = read('../wrangler.toml');
  const stageId = read('../wrangler.customer.toml').match(/\[\[env\.staging\.d1_databases\]\][\s\S]*?database_id = "([^"]+)"/)[1];
  assert.equal(config.match(/^database_id = "([^"]+)"$/m)[1], stageId);
  assert.notEqual(config.match(/^database_id = "([^"]+)"$/m)[1], site.match(/^database_id = "([^"]+)"$/m)[1]);
  assert.deepEqual([...config.matchAll(/^pattern = "([^"]+)"$/gm)].map(match => match[1]), [new URL(bridge).hostname]);
  for (const line of ['workers_dev = false', 'preview_urls = false', 'compatibility_flags = ["nodejs_compat"]',
    'main = "./workers/website-lead-bridge.mjs"', 'WEBSITE_LEAD_BRIDGE_ENV = "staging"',
    'WEBSITE_LEAD_BRIDGE_INERT = "true"', '[version_metadata]']) {
    assert.ok(config.split('\n').includes(line), line);
  }
  assert.doesNotMatch(config, /migrations_dir|^WEBSITE_LEAD_BRIDGE_SECRET\s*=/m);
  const draft = read('../workers/migration-drafts/0002_website_lead_close_audit.sql.draft');
  assert.equal(readdirSync(new URL('../workers/migrations/', import.meta.url)).some(file => file.includes('close_audit')), false);
  assert.match(draft, /REFERENCES marketing_leads\(id\) ON DELETE CASCADE/);
  assert.match(draft, /event_id TEXT NOT NULL UNIQUE/);
  assert.doesNotMatch(draft, /\b(?:DROP|UPDATE|ALTER|INSERT)\b/i);
});

test('default is offline and participation, SHA, origin, and fixture controls fail before any request', async () => {
  const noNetwork = () => assert.fail('unexpected request');
  assert.equal((await checkI03Staging([], env, noNetwork)).mode, 'configuration-only');
  for (const [args, input] of [
    [['--send'], env], [['--probe-fixtures'], env],
    [['--probe-edge'], { ...env, TROVAN_RELEASE_TARGET: 'production' }],
    [['--probe-edge'], { ...env, I03_APPROVED_RELEASE_SHA: 'b'.repeat(40) }],
    [['--probe-edge'], { ...env, STAGING_BACKEND_URL: 'https://trytrovan.com' }],
    [['--probe-edge'], { ...env, I03_APPROVED_BACKEND_ORIGIN: staff }],
    [['--probe-edge'], { ...env, TROVAN_STAGING_ACCESS_ORIGINS: backend }],
    [['--probe-edge', '--probe-fixtures'], { ...env, I03_ALLOW_FIXTURE_SESSION_TOUCH: '' }],
    [['--probe-edge', '--probe-fixtures'], { ...env, STAGING_FIXTURE_SECOND_ORG_ID: primary }],
    [['--probe-edge', '--check-inbox'], { ...env, STAGING_LEAD_VERIFIED_INBOX: 'sales@trytrovan.com' }],
  ]) await assert.rejects(checkI03Staging(args, input, noNetwork), error => error.code !== 'ERR_ASSERTION');
});

test('edge probe requires exact protected builds but never presents an app session or bridge credential', async () => {
  const { calls, transport } = fixture();
  const output = await checkI03Staging(['--probe-edge'], env, transport);
  assert.equal(output.ok, true);
  assert.equal(output.providerBindingsVerified, false);
  assert.equal(output.fixtureSessionTouchEnabled, false);
  assert.equal(output.impliesSendApproval, false);
  assert.equal(calls.some(call => call.token || call.url.pathname === '/api/auth/me'), false);
  assert.equal(calls.filter(call => call.url.origin === bridge).length, 1);
  assert.equal(calls.find(call => call.url.origin === bridge).edgeId, null);
  assert.equal(calls.filter(call => call.url.pathname === '/api/health/runtime' && call.edgeId).length, 2);
});

test('explicit fixture and inbox checks validate live shapes without leaking fixture evidence', async () => {
  const { calls, transport } = fixture();
  const output = await checkI03Staging(['--probe-edge', '--probe-fixtures', '--check-inbox'], env, transport);
  assert.equal(output.ok, true);
  assert.equal(output.fixtureSessionTouchEnabled, true);
  assert.ok(output.checks.some(row => row.name === 'bridge:staff-correlated-receipt-miss'));
  assert.ok(output.checks.some(row => row.name === 'website:fresh-inbox-proof'));
  assert.equal(calls.filter(call => call.url.pathname === '/api/auth/me').length, 3);
  assert.doesNotMatch(JSON.stringify(output), /private-session|fixture-token|fixture-private|fixture-edge|trytrovan\.com/);
});

for (const [variation, failed] of [
  [{ publicEdge: true }, 'access:website:anonymous-denied'],
  [{ wrongSha: true }, 'release:backend-sha'],
  [{ duplicateSession: true }, 'fixtures:second-identity'],
  [{ miss: 'generic' }, 'bridge:staff-correlated-receipt-miss'],
  [{ miss: 'wrong-id' }, 'bridge:staff-correlated-receipt-miss'],
  [{ inboxMismatch: true }, 'website:fresh-inbox-proof'],
]) {
  test(`stops on ${Object.keys(variation)[0]} without claiming readiness`, async () => {
    const { transport } = fixture(variation);
    const output = await checkI03Staging(['--probe-edge', '--probe-fixtures', '--check-inbox'], env, transport);
    assert.equal(output.ok, false);
    assert.deepEqual(output.checks.at(-1), { name: failed, status: 'fail' });
  });
}
