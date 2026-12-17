import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { WorkosService } from './workos.service';

const settings: Record<string, string> = {
  WORKOS_API_KEY: 'sk_test_customer',
  WORKOS_CLIENT_ID: 'client_customer',
  WORKOS_CONNECTION_ID: 'conn_customer',
  WORKOS_REDIRECT_URI: 'https://app.example.test/auth/callback',
  STAFF_WORKOS_API_KEY: 'sk_test_staff',
  STAFF_WORKOS_CLIENT_ID: 'client_staff',
  STAFF_WORKOS_REDIRECT_URI: 'https://staff.example.test/auth/callback',
  STAFF_WORKOS_LOGOUT_REDIRECT_URI: 'https://staff.example.test/login',
};

function service(overrides: Record<string, string | undefined> = {}) {
  const values = { ...settings, ...overrides };
  return new WorkosService({
    get: (key: string, fallback?: string) => values[key] ?? fallback,
    getOrThrow: (key: string) => {
      if (!values[key]) throw new Error(`${key} is required`);
      return values[key];
    },
  } as ConfigService);
}

describe('separate WorkOS staff application', () => {
  it('uses distinct application IDs and redirects for customer and staff authorization', () => {
    const workos = service();
    expect(workos.isStaffAuthConfigured()).toBe(true);
    const customer = new URL(workos.getAuthorizationUrl({ audience: 'customer', state: 'customer', codeChallenge: 'challenge' }));
    const staff = new URL(workos.getAuthorizationUrl({ audience: 'staff', state: 'staff', codeChallenge: 'challenge' }));
    expect(customer.searchParams.get('client_id')).toBe('client_customer');
    expect(customer.searchParams.get('redirect_uri')).toBe('https://app.example.test/auth/callback');
    expect(customer.searchParams.get('connection_id')).toBe('conn_customer');
    expect(staff.searchParams.get('client_id')).toBe('client_staff');
    expect(staff.searchParams.get('redirect_uri')).toBe('https://staff.example.test/auth/callback');
    expect(staff.searchParams.get('connection_id')).toBeNull();
  });

  it('redeems staff codes only with the staff application client ID', async () => {
    const workos = service();
    const staffExchange = vi.fn().mockResolvedValue({ accessToken: 'staff-token' });
    const customerExchange = vi.fn();
    (workos as any).staffWorkos.userManagement.authenticateWithCode = staffExchange;
    (workos as any).workos.userManagement.authenticateWithCode = customerExchange;
    await workos.authenticateWithCode({ audience: 'staff', code: 'code', codeVerifier: 'verifier' });
    expect(staffExchange).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client_staff', code: 'code', codeVerifier: 'verifier' }));
    expect(customerExchange).not.toHaveBeenCalled();
  });

  it.each([
    { STAFF_WORKOS_API_KEY: undefined },
    { STAFF_WORKOS_CLIENT_ID: undefined },
    { STAFF_WORKOS_CLIENT_ID: 'client_customer' },
    { STAFF_WORKOS_REDIRECT_URI: undefined },
    { STAFF_WORKOS_LOGOUT_REDIRECT_URI: undefined },
  ])('fails closed when staff application configuration is incomplete or shared', (overrides) => {
    const workos = service(overrides);
    expect(workos.isStaffAuthConfigured()).toBe(false);
    expect(() => workos.getAuthorizationUrl({ audience: 'staff' })).toThrow('not configured');
  });
});
