import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtectedWorkos } from './protected-workos';

const expiresAtMs = Date.now() + 300_000;
const operator = {
  userId: 'user_operator', email: 'operator@example.test', organizationId: 'org_internal',
  sessionId: 'session_current', totp: '012345', expiresAtMs,
};
const owner = { userId: 'user_owner', email: 'owner@example.test', organizationId: 'org_fleet', expiresAtMs };
const expires = new Date(Date.now() + 3_600_000);

function fixture(identity = { ...owner }, overrides: Record<string, string> = {}, onReply?: (path: string) => void) {
  const config = {
    NODE_ENV: 'staging', AUTH_PROVIDER: 'workos', TROVAN_PROTECTED_WORKOS_ENABLED: '1',
    WORKOS_CLIENT_ID: 'client_customer', STAFF_WORKOS_CLIENT_ID: 'client_staff',
    WORKOS_API_KEY: 'sk_test_customer', STAFF_WORKOS_API_KEY: 'sk_test_staff',
    ...overrides,
  };
  const api = new ProtectedWorkos({ get: (name: string) => config[name] } as ConfigService);
  const user = { object: 'user', id: identity.userId, email: identity.email.toUpperCase(), email_verified: true };
  const member = {
    object: 'organization_membership', user_id: identity.userId,
    organization_id: identity.organizationId, status: 'active',
  };
  const session = {
    object: 'session', id: operator.sessionId, status: 'active', user_id: identity.userId,
    organization_id: identity.organizationId, expires_at: expires.toISOString(),
    ended_at: null, auth_method: 'password',
  };
  const factor = { object: 'authentication_factor', type: 'totp', id: 'auth_factor_1', user_id: identity.userId };
  const challenge = {
    object: 'authentication_challenge', id: 'auth_challenge_1', authentication_factor_id: factor.id,
  };
  const verified = { valid: true, challenge: { ...challenge } };
  const page = <T>(entry: T) => ({ object: 'list', data: [entry], list_metadata: { before: null, after: null } });
  const memberships = page(member);
  const factors = page(factor);
  const path = '/user_management/users/' + identity.userId;
  const responses = new Map<string, unknown>([
    [path, user],
    [path + '/sessions?limit=100', page(session)],
    [path + '/auth_factors?limit=2', factors],
    ['/user_management/organization_memberships?user_id=' + identity.userId +
      '&organization_id=' + identity.organizationId + '&limit=2', memberships],
    ['/auth/factors/auth_factor_1/challenge', challenge],
    ['/auth/challenges/auth_challenge_1/verify', verified],
  ]);
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    const address = new URL(url);
    const response = responses.get(address.pathname + address.search);
    if (address.origin !== 'https://api.workos.com' || options.redirect !== 'error' ||
      new Headers(options.headers).get('cache-control') !== 'no-store' ||
      !options.signal || !response) throw new Error('Unexpected request');
    onReply?.(address.pathname);
    return Response.json(response);
  });
  vi.stubGlobal('fetch', fetcher);
  return { api, fetcher, user, member, memberships, session, factor, factors, challenge, verified };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('protected rehearsal WorkOS boundary', () => {
  it.each([
    { NODE_ENV: 'production' }, { NODE_ENV: 'test' }, { AUTH_PROVIDER: 'local-config' },
    { TROVAN_PROTECTED_WORKOS_ENABLED: undefined }, { TROVAN_PROTECTED_WORKOS_ENABLED: 'true' },
    { STAFF_WORKOS_API_KEY: 'sk_live_invalid' }, { WORKOS_API_KEY: 'sk_live_invalid' },
    { STAFF_WORKOS_CLIENT_ID: 'client_customer' }, { STAFF_WORKOS_API_KEY: 'sk_test_customer' },
  ])('makes no requests outside a distinct gated staging pair (%#)', async overrides => {
    const { api, fetcher } = fixture(owner, overrides);
    await expect(api.verifyOwner(owner)).rejects.toThrow(ForbiddenException);
    await expect(api.verifyStaff(operator)).rejects.toThrow(ForbiddenException);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects malformed IDs and incomplete codes before any request', async () => {
    const { api, fetcher } = fixture();
    await expect(api.verifyOwner({ ...owner, userId: 'user_1/../user_2' })).rejects.toThrow(ForbiddenException);
    await expect(api.verifyStaff({ ...operator, totp: '' })).rejects.toThrow(ForbiddenException);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('uses only the customer key for a read-only first-owner lookup', async () => {
    const { api, fetcher } = fixture();
    await expect(api.verifyOwner(owner)).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [, options] of fetcher.mock.calls) {
      expect(options.method).toBe('GET');
      expect(options.headers).toMatchObject({ Authorization: 'Bearer sk_test_customer' });
    }
  });

  it.each([Date.now() - 1, NaN, Infinity])('rejects invalid deadlines before any HTTP call (%#)', async deadline => {
    const { api, fetcher } = fixture();
    await expect(api.verifyOwner({ ...owner, expiresAtMs: deadline })).rejects.toThrow(ForbiddenException);
    await expect(api.checkStaff({ ...operator, expiresAtMs: deadline })).rejects.toThrow(ForbiddenException);
    await expect(api.verifyStaff({ ...operator, expiresAtMs: deadline })).rejects.toThrow(ForbiddenException);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['review', '/auth_factors', 0],
    ['review', '/challenge', 1],
    ['session', '/challenge', 1],
    ['review', '/verify', 2],
    ['challenge', '/verify', 2],
  ] as const)('stops at the %s deadline during %s (%#)', async (limit, endpoint, postCount) => {
    let now = Date.now();
    const deadline = now + 500;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { api, fetcher, session, challenge } = fixture(operator, {}, path => {
      if (path.endsWith(endpoint)) now = deadline;
    });
    const expiry = new Date(deadline).toISOString();
    if (limit === 'session') session.expires_at = expiry;
    if (limit === 'challenge') Object.assign(challenge, { expires_at: expiry });
    const identity = limit === 'review' ? { ...operator, expiresAtMs: deadline } : operator;
    await expect(api.verifyStaff(identity)).rejects.toThrow(ForbiddenException);
    expect(fetcher.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(postCount);
  });

  it.each([
    ['user', { id: 'user_other' }], ['user', { email: 'other@example.test' }],
    ['user', { email_verified: false }], ['member', { status: 'pending' }],
    ['member', { organization_id: 'org_other' }], ['member', { user_id: 'user_2' }],
    ['memberships', { list_metadata: { after: 'next', before: null } }],
  ] as const)('rejects unverified or ambiguous owner %s (%#)', async (field, changes) => {
    const ctx = fixture();
    Object.assign(ctx[field], changes);
    await expect(ctx.api.verifyOwner(owner)).rejects.toThrow(ForbiddenException);
  });

  it('binds a fresh TOTP verification to the exact active Staff login and rechecks factor continuity', async () => {
    const { api, fetcher, factor, factors, member } = fixture(operator);
    factors.list_metadata.before = factor.id;
    const proof = await api.verifyStaff(operator);
    expect(proof).toEqual({ expiresAt: expires, factorId: factor.id });
    for (const [, options] of fetcher.mock.calls) {
      expect(options.headers).toMatchObject({ Authorization: 'Bearer sk_test_staff' });
    }
    expect(fetcher.mock.calls.filter(([, o]) => o.method === 'POST').map(([, o]) => o.body))
      .toEqual(['{}', '{"code":"012345"}']);
    const bound = { ...operator, factorId: proof.factorId };
    await expect(api.checkStaff(bound)).resolves.toEqual(proof);
    factors.list_metadata.before = null;
    factor.id = 'auth_factor_replaced';
    await expect(api.checkStaff(bound)).rejects.toThrow(ForbiddenException);
    await expect(api.checkStaff(operator)).resolves.toEqual({ expiresAt: expires, factorId: factor.id });
    member.status = 'inactive';
    await expect(api.checkStaff(operator)).rejects.toThrow(ForbiddenException);
  });

  it.each([
    ['session', { status: 'revoked' }], ['session', { ended_at: 'yesterday' }],
    ['session', { organization_id: 'org_other' }], ['session', { user_id: 'user_other' }],
    ['session', { client_id: 'client_customer' }], ['session', { id: 'session_other' }],
    ['session', { auth_method: 'impersonation' }], ['session', { impersonator: {} }],
    ['session', { auth_method: ['password'] }], ['session', { expires_at: '2999-02-30T12:00:00Z' }],
    ['session', { expires_at: '2020-01-01T00:00:00.000Z' }], ['session', { expires_at: 'invalid' }],
    ['factor', { type: 'sms' }], ['factor', { status: 'inactive' }], ['factor', { user_id: 'user_other' }],
    ['factors', { data: [] }], ['user', { email_verified: false }], ['member', { status: 'inactive' }],
  ] as const)('rejects invalid Staff %s before any challenge (%#)', async (field, changes) => {
    const ctx = fixture(operator);
    Object.assign(ctx[field], changes);
    await expect(ctx.api.verifyStaff(operator)).rejects.toThrow(ForbiddenException);
    expect(ctx.fetcher.mock.calls.every(([, o]) => o.method === 'GET')).toBe(true);
  });

  it.each([
    ['challenge', { authentication_factor_id: 'auth_factor_wrong' }],
    ['challenge', { expires_at: '2020-01-01T00:00:00.000Z' }],
    ['verified', { valid: false }], ['verified', { valid: 'true' }],
    ['verified', { challenge: { object: 'authentication_challenge', id: 'auth_challenge_other',
      authentication_factor_id: 'auth_factor_1' } }],
  ] as const)('rejects inconsistent %s MFA evidence (%#)', async (field, changes) => {
    const ctx = fixture(operator);
    Object.assign(ctx[field], changes);
    await expect(ctx.api.verifyStaff(operator)).rejects.toThrow(ForbiddenException);
  });

  it('fails closed without forwarding provider details on outages or malformed responses', async () => {
    const { api, fetcher } = fixture(operator);
    fetcher.mockRejectedValueOnce(new Error('internal provider detail: ' + operator.sessionId));
    await expect(api.verifyStaff(operator)).rejects.toThrow(/^WorkOS verification unavailable$/);
    fetcher.mockResolvedValueOnce(new Response('sensitive error', { status: 429 }));
    await expect(api.verifyStaff(operator)).rejects.toThrow(/^WorkOS verification unavailable$/);
    fetcher.mockResolvedValueOnce(new Response('invalid JSON'));
    await expect(api.verifyStaff(operator)).rejects.toThrow(/^WorkOS verification unavailable$/);
  });
});
