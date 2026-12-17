import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { WorkosService } from '../../common/integrations/workos.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const validState = 'a'.repeat(43);
const validChallenge = 'b'.repeat(43);
const providerToken = (clientId: string) => `header.${Buffer.from(JSON.stringify({ client_id: clientId, sid: 'provider-session' })).toString('base64url')}.signature`;

describe('staff WorkOS boundary', () => {
  const config = { get: vi.fn((key: string) => ({
    TROVAN_OPERATOR_WORKOS_USER_IDS: 'user_staff',
    TROVAN_OPERATOR_ORGANIZATION_ID: 'org_internal',
    WORKOS_CLIENT_ID: 'client_customer',
    STAFF_WORKOS_CLIENT_ID: 'client_staff',
  } as Record<string, string>)[key]) };
  const workos = {
    isConfigured: vi.fn(() => true),
    isStaffAuthConfigured: vi.fn(() => true),
    getAuthorizationUrl: vi.fn(() => 'https://workos.example/authorize'),
    authenticateWithCode: vi.fn(),
  };
  const organizations = { provisionIdentityUser: vi.fn() };
  const service = new AuthService(
    config as unknown as ConfigService,
    {} as never,
    organizations as never,
    workos as unknown as WorkosService,
    {} as never,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    workos.isStaffAuthConfigured.mockReturnValue(true);
  });

  it('rejects a staff authorize request without a browser PKCE transaction', async () => {
    await expect(service.getWorkosAuthorizeUrl(undefined, '', validChallenge, 'staff')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(workos.getAuthorizationUrl).not.toHaveBeenCalled();
  });

  it('does not issue an authorize URL without a fixed staff redirect configuration', async () => {
    workos.isStaffAuthConfigured.mockReturnValue(false);
    await expect(service.getWorkosAuthorizeUrl(undefined, validState, validChallenge, 'staff')).resolves.toBeNull();
    expect(workos.getAuthorizationUrl).not.toHaveBeenCalled();
  });

  it('ignores any organization argument on the staff path', async () => {
    await service.getWorkosAuthorizeUrl('org_customer', validState, validChallenge, 'staff');
    expect(workos.getAuthorizationUrl).toHaveBeenCalledWith({
      organizationId: undefined, audience: 'staff', state: validState, codeChallenge: validChallenge,
    });
  });

  it('rejects a customer WorkOS identity before provisioning an application user', async () => {
    workos.authenticateWithCode.mockResolvedValueOnce({ user: { id: 'user_customer', email: 'customer@example.com' }, accessToken: providerToken('client_staff') });
    await expect(service.loginWithWorkosCode('code', undefined, undefined, validChallenge, 'staff')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(organizations.provisionIdentityUser).not.toHaveBeenCalled();
  });

  it('rejects an approved identity provisioned into a customer organization', async () => {
    workos.authenticateWithCode.mockResolvedValueOnce({ user: { id: 'user_staff', email: 'staff@example.com' }, accessToken: providerToken('client_staff') });
    organizations.provisionIdentityUser.mockResolvedValueOnce({ organization: { id: 'org_customer' } });
    await expect(service.loginWithWorkosCode('code', undefined, undefined, validChallenge, 'staff')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a customer-application code on the staff callback before provisioning', async () => {
    workos.authenticateWithCode.mockResolvedValueOnce({ user: { id: 'user_staff', email: 'staff@example.com' }, accessToken: providerToken('client_customer') });
    await expect(service.loginWithWorkosCode('code', undefined, undefined, validChallenge, 'staff')).rejects.toThrow('application mismatch');
    expect(organizations.provisionIdentityUser).not.toHaveBeenCalled();
  });

  it('keeps an approved staff identity in a customer organization on the customer audience', async () => {
    const createSession = vi.spyOn(service as any, 'createApplicationSession').mockResolvedValueOnce({ accessToken: 'customer-token' });
    workos.authenticateWithCode.mockResolvedValueOnce({ user: { id: 'user_staff', email: 'staff@example.com' }, accessToken: providerToken('client_customer') });
    organizations.provisionIdentityUser.mockResolvedValueOnce({
      organization: { id: 'org_customer', slug: 'customer' },
      user: { id: 'local-staff', email: 'staff@example.com' },
      membership: { id: 'member-customer', role: 'ADMIN', roles: ['ADMIN'] },
    });
    await expect(service.loginWithWorkosCode('code', undefined, undefined, validChallenge, 'customer')).resolves.toMatchObject({ accessToken: 'customer-token' });
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'local-staff', organizationId: 'org_customer' }), 'workos', undefined, 'provider-session', 'customer');
    createSession.mockRestore();
  });

  it('rejects a customer-application session targeting the internal operator organization', async () => {
    const createSession = vi.spyOn(service as any, 'createApplicationSession');
    workos.authenticateWithCode.mockResolvedValueOnce({ user: { id: 'user_staff', email: 'staff@example.com' }, accessToken: providerToken('client_customer') });
    organizations.provisionIdentityUser.mockResolvedValueOnce({ organization: { id: 'org_internal' } });
    await expect(service.loginWithWorkosCode('code', undefined, undefined, validChallenge, 'customer')).rejects.toThrow('operator organization requires staff sign-in');
    expect(createSession).not.toHaveBeenCalled();
    createSession.mockRestore();
  });

  it('keeps ordinary customer WorkOS login on the customer application', async () => {
    const createSession = vi.spyOn(service as any, 'createApplicationSession').mockResolvedValueOnce({ accessToken: 'customer-token' });
    workos.authenticateWithCode.mockResolvedValueOnce({ user: { id: 'user_customer', email: 'customer@example.com' }, accessToken: providerToken('client_customer') });
    organizations.provisionIdentityUser.mockResolvedValueOnce({
      organization: { id: 'org_customer', slug: 'customer' },
      user: { id: 'local-customer', email: 'customer@example.com' },
      membership: { id: 'member-customer', role: 'ADMIN', roles: ['ADMIN'] },
    });
    await expect(service.loginWithWorkosCode('code', undefined, undefined, validChallenge, 'customer')).resolves.toMatchObject({ accessToken: 'customer-token' });
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'local-customer' }), 'workos', undefined, 'provider-session', 'customer');
    createSession.mockRestore();
  });

  it('issues staff audience only for the separate staff application and approved organization', async () => {
    const createSession = vi.spyOn(service as any, 'createApplicationSession').mockResolvedValueOnce({ accessToken: 'staff-token' });
    workos.authenticateWithCode.mockResolvedValueOnce({ user: { id: 'user_staff', email: 'staff@example.com' }, accessToken: providerToken('client_staff') });
    organizations.provisionIdentityUser.mockResolvedValueOnce({
      organization: { id: 'org_internal', slug: 'internal' },
      user: { id: 'local-staff', email: 'staff@example.com' },
      membership: { id: 'member-staff', role: 'OWNER', roles: ['OWNER'] },
    });
    await expect(service.loginWithWorkosCode('code', undefined, undefined, validChallenge, 'staff')).resolves.toMatchObject({ accessToken: 'staff-token' });
    expect(workos.authenticateWithCode).toHaveBeenCalledWith(expect.objectContaining({ audience: 'staff' }));
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'local-staff' }), 'workos', undefined, 'provider-session', 'staff');
    createSession.mockRestore();
  });

  it('does not forward browser-supplied return URLs or invitations from the staff callback', async () => {
    const loginWithWorkosCode = vi.fn().mockResolvedValue({ accessToken: 'synthetic-staff-token' });
    const controller = new AuthController({ loginWithWorkosCode } as unknown as AuthService);
    await controller.staffWorkosCallback({
      code: 'code', codeVerifier: validChallenge,
      invitationToken: 'customer-invitation',
      returnTo: 'https://untrusted.example.test/collect',
      redirectUri: 'https://untrusted.example.test/callback',
    } as never, { ip: '127.0.0.1' });
    expect(loginWithWorkosCode).toHaveBeenCalledWith(
      'code', { userAgent: null, ipAddress: '127.0.0.1' }, undefined, validChallenge, 'staff',
    );
  });

  it('revokes the staff login before returning the server-configured staff logout URL', async () => {
    const update = vi.fn().mockResolvedValue({ affected: 1 });
    const getLogoutUrl = vi.fn().mockReturnValue('https://workos.example/staff-logout');
    const logoutService = Object.assign(Object.create(AuthService.prototype), {
      authSessions: {
        findOne: vi.fn().mockResolvedValue({ id: 'session', authProvider: 'workos', providerSessionId: 'provider-session' }),
        update,
      },
      workosService: { getLogoutUrl },
    }) as AuthService;
    await expect(logoutService.getLogoutUrl('session', 'user', 'staff')).resolves.toBe('https://workos.example/staff-logout');
    expect(update).toHaveBeenCalledWith({ id: 'session', userId: 'user' }, { revokedAt: expect.any(Date) });
    expect(getLogoutUrl).toHaveBeenCalledWith('provider-session', 'staff');
  });
});
