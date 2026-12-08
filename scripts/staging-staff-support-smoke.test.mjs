import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runStagingStaffSupportRead } from './staging-staff-support-smoke.mjs';

const backend = 'https://api.stage.example.test';
const sha = 'a'.repeat(40);
const id = (end) => '10000000-0000-4000-8000-00000000000' + end;
const root = '/api/staff/support-sessions';
const session = root + '/' + id(5);
const scope = session + '/organizations/' + id(1);
const env = {
  TROVAN_RELEASE_TARGET: 'staging', RELEASE_SHA: sha,
  TROVAN_STAGING_SUPPORT_READ_APPROVED_SHA: sha,
  STAGING_BACKEND_URL: backend, TROVAN_STAGING_ACCESS_ORIGINS: backend,
  TROVAN_STAGING_ACCESS_CLIENT_ID: 'edge-fixture-id',
  TROVAN_STAGING_ACCESS_CLIENT_SECRET: 'edge-fixture-secret',
  STAGING_FIXTURE_PRIMARY_ORG_ID: id(1), STAGING_FIXTURE_SECOND_ORG_ID: id(2),
  STAGING_FIXTURE_STAFF_ORG_ID: id(3), STAGING_FIXTURE_STAFF_USER_ID: id(4),
  STAGING_OPERATOR_AUTH_TOKEN: 'staff-fixture-secret', STAGING_AUTH_TOKEN: 'customer-fixture-secret',
};
const capability = 's'.repeat(43);
const forbiddenOutput = /fixture-secret|ssssssss|10000000-|provider detail|Synthetic Fleet/;
const wrapped = (data, status = 200) => Response.json({ data, error: null },
  { status, headers: { 'Cache-Control': 'no-store' } });

function fixture(failure) {
  const calls = [];
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(createdAt) + (failure === 'wrong-expiry' ? 910_000 : 900_000)).toISOString();
  const scopeStamp = { id: id(5), expiresAt };
  let result;
  let closed = false;
  let runtimeReads = 0;
  const fetchImpl = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    assert.equal(url.origin, backend);
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal);
    const headers = new Headers(init.headers);
    const token = headers.get('authorization');
    const cap = headers.get('x-trovan-support-capability');
    const method = init.method ?? 'GET';
    calls.push([method, url.pathname + url.search]);
    if (!headers.has('cf-access-client-secret')) {
      assert.equal(token, null);
      assert.equal(cap, null);
      assert.equal(url.pathname, '/api/health/runtime');
      return new Response(null, { status: failure === 'open-edge' ? 200 : 403 });
    }
    assert.equal(headers.get('cf-access-client-secret'), env.TROVAN_STAGING_ACCESS_CLIENT_SECRET);
    assert.equal(headers.get('cf-access-client-id'), env.TROVAN_STAGING_ACCESS_CLIENT_ID);
    if (url.pathname === '/api/health/runtime') {
      assert.equal(token, null);
      assert.equal(cap, null);
      runtimeReads++;
      return wrapped({ runtime: { release: { sha: failure === 'wrong-sha' ||
        (failure === 'drift-after-close' && runtimeReads > 1) ? 'b'.repeat(40) : sha } } });
    }
    if (url.pathname === '/api/auth/me' && token === 'Bearer ' + env.STAGING_AUTH_TOKEN) {
      return wrapped({ user: { id: id(6), organizationId: failure === 'wrong-tenant' ? id(2) : id(1),
        authProvider: 'workos', roles: ['OWNER'], sessionId: 'customer-application-fixture' } });
    }
    assert.equal(token, 'Bearer ' + env.STAGING_OPERATOR_AUTH_TOKEN);
    if (url.pathname === '/api/auth/me') return wrapped({ user: {
      id: failure === 'wrong-operator' ? id(8) : id(4), organizationId: id(3),
      authProvider: 'workos', roles: ['ADMIN'], sessionId: 'staff-application-fixture',
    } });
    if (url.pathname === '/api/staff/organizations') {
      const items = [{ id: id(1) }];
      return wrapped({ items, total: failure === 'bad-staff-page' ? 2 : 1, nextCursor: null });
    }
    if (url.pathname === root && method === 'POST') {
      assert.equal(cap, null);
      assert.equal(result, undefined, 'no retry of the creation request');
      const { organizationId, reason, ticketReference } = JSON.parse(init.body);
      assert.equal(organizationId, id(1));
      assert.equal(reason, 'Synthetic staging support verification ' + ticketReference);
      result = { id: id(5), staffUserId: id(4), targetOrganizationId: id(1),
        reason, ticketReference, workspaceAccessEnabled: false, revokedAt: null, createdAt, expiresAt };
      if (failure === 'lost-start-response') throw new Error('provider detail');
      return wrapped({ ...result, targetOrganizationId: failure === 'mismatched-create' ? id(2) : id(1),
        capabilityToken: capability }, 201);
    }
    if (url.pathname === scope + '/profile') {
      assert.equal(cap, capability);
      return wrapped({ supportSession: scopeStamp,
        organization: { id: failure === 'wrong-profile' ? id(2) : id(1), name: 'Synthetic Fleet' } });
    }
    if (url.pathname === scope + '/activity') {
      assert.equal(cap, capability);
      const items = ['support_session.start', 'support_session.read_organization_profile'].map((action, index) => ({
        id: 'audit-' + index, action, entityType: 'staff_support_session', actorId: id(4),
        entityId: failure === 'wrong-audit' && index === 1 ? id(9) : id(5),
        createdAt: new Date(Date.parse(createdAt) + (index ? 1 : -1)).toISOString(),
      }));
      return wrapped({ items, total: 2, limit: 50, nextCursor: null, supportSession: scopeStamp });
    }
    if (url.pathname === session && method === 'DELETE') {
      assert.equal(cap, null);
      assert.equal(closed, false);
      if (failure === 'close-unknown') throw new Error('provider detail');
      closed = true;
      return wrapped({});
    }
    if (url.pathname === session && url.search) {
      assert.equal(url.search, '?availabilityFor=' + id(1));
      assert.equal(cap, capability);
      assert.equal(closed, true);
      return wrapped({}, failure === 'still-available' ? 200 : 403);
    }
    if (url.pathname === session && method === 'GET') {
      assert.equal(cap, null);
      return wrapped({ ...result, revokedAt: closed ? createdAt : null, revokedByUserId: closed ? id(4) : null });
    }
    assert.fail('No other endpoint is in the exercise');
  };
  return { fetchImpl, calls, writes: () => calls.filter(([method]) => method !== 'GET') };
}

test('config and CLI require deliberate staging-only execution before any request', async () => {
  for (const overrides of [
    { TROVAN_RELEASE_TARGET: 'production' }, { CI: 'true' }, { TROVAN_STAGING_SUPPORT_READ_APPROVED_SHA: '' },
    { STAGING_FIXTURE_SECOND_ORG_ID: id(1) }, { STAGING_FIXTURE_STAFF_USER_ID: 'not-a-uuid' },
    { STAGING_AUTH_TOKEN: env.STAGING_OPERATOR_AUTH_TOKEN }, { STAGING_BACKEND_URL: 'https://api.other.test' },
  ]) {
    let touched = false;
    await assert.rejects(runStagingStaffSupportRead({ ...env, ...overrides }, () => { touched = true; }));
    assert.equal(touched, false);
  }
  const cmd = spawnSync(process.execPath, [fileURLToPath(new URL('./staging-staff-support-smoke.mjs', import.meta.url))],
    { env, encoding: 'utf8', timeout: 3_000 });
  assert.ifError(cmd.error);
  assert.equal(cmd.status, 1);
  assert.match(cmd.stderr, /requires --execute/);
  assert.equal(cmd.stdout, '');
  assert.doesNotMatch(cmd.stderr, forbiddenOutput);
});

test('opens one session, reads its profile and committed audit, closes it and confirms denial', async () => {
  const f = fixture();
  const result = await runStagingStaffSupportRead(env, f.fetchImpl);
  assert.equal(result.ok, true);
  assert.equal(result.sha, sha);
  assert.equal(result.scope, 'staging-support-api-read-only');
  assert.deepEqual(Object.keys(result).sort(), ['checks', 'exerciseId', 'ok', 'scope', 'sha']);
  assert.deepEqual(f.writes(), [['POST', root], ['DELETE', session]]);
  assert.deepEqual(f.calls.slice(-6), [['GET', scope + '/profile'], ['GET', scope + '/activity'],
    ['DELETE', session], ['GET', session], ['GET', session + '?availabilityFor=' + id(1)], ['GET', '/api/health/runtime']]);
  assert.doesNotMatch(JSON.stringify(result), forbiddenOutput);
});

test('an open edge, wrong SHA/identity or incomplete list stops before opening a session', async () => {
  for (const failure of ['open-edge', 'wrong-sha', 'wrong-tenant', 'wrong-operator', 'bad-staff-page']) {
    const f = fixture(failure);
    await assert.rejects(runStagingStaffSupportRead(env, f.fetchImpl), /protected stage|pinned WorkOS sessions/);
    assert.deepEqual(f.writes(), []);
  }
});

test('an uncertain creation is never replayed and cannot trigger a close of another session', async () => {
  for (const failure of ['lost-start-response', 'mismatched-create']) {
    const f = fixture(failure);
    await assert.rejects(runStagingStaffSupportRead(env, f.fetchImpl), error => {
      assert.match(error.message, /close was not confirmed/);
      assert.doesNotMatch(error.message, forbiddenOutput);
      return true;
    });
    assert.deepEqual(f.writes(), [['POST', root]]);
  }
});

test('an invalid scoped read closes only the just-opened session and withholds a pass', async () => {
  for (const failure of ['wrong-profile', 'wrong-audit', 'wrong-expiry']) {
    const f = fixture(failure);
    await assert.rejects(runStagingStaffSupportRead(env, f.fetchImpl), /scoped .*; this session was closed/);
    assert.deepEqual(f.writes(), [['POST', root], ['DELETE', session]]);
    assert.deepEqual(f.calls.at(-1), ['GET', session]);
  }
});

test('a failed close, unexpected availability or changed SHA never yields positive evidence', async () => {
  for (const [failure, message] of [
    ['close-unknown', /close was not confirmed/],
    ['still-available', /closed session availability/],
    ['drift-after-close', /final approved SHA/],
  ]) {
    const f = fixture(failure);
    await assert.rejects(runStagingStaffSupportRead(env, f.fetchImpl), message);
    assert.deepEqual(f.writes(), [['POST', root], ['DELETE', session]]);
  }
});
