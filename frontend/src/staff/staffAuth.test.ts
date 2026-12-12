import { beforeEach, describe, expect, it, vi } from 'vitest';
import { beginStaffSignIn, completeStaffSignIn } from './staffAuth';

const { apiFetchResponse, setAuthToken, clearAuthToken, getAuthToken, listStaffOrganizations } = vi.hoisted(() => ({
  apiFetchResponse: vi.fn(), setAuthToken: vi.fn(), clearAuthToken: vi.fn(), getAuthToken: vi.fn(), listStaffOrganizations: vi.fn(),
}));
vi.mock('../services/apiClient', () => ({ apiFetchResponse, setAuthToken, clearAuthToken, getAuthToken }));
vi.mock('../services/staffOrganizations', () => ({ listStaffOrganizations }));

const response = (data: unknown) => ({ json: async () => ({ data, error: null, meta: {} }) });

describe('isolated staff WorkOS sign-in', () => {
  const store = new Map<string, string>();
  const assign = vi.fn();
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    vi.stubGlobal('window', { location: { assign } });
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => bytes.fill(9),
      subtle: { digest: async () => new Uint8Array(32).fill(5).buffer },
    });
    getAuthToken.mockReturnValue(null);
  });

  it('uses only the fixed staff authorize endpoint and redirects to WorkOS', async () => {
    apiFetchResponse.mockResolvedValueOnce(response({ url: 'https://example.workos.com/authorize' }));
    await beginStaffSignIn();
    expect(apiFetchResponse.mock.calls[0][0]).toMatch(/^\/api\/auth\/workos\/staff\/authorize-url\?/);
    expect(apiFetchResponse.mock.calls[0][0]).not.toContain('redirectUri');
    expect(assign).toHaveBeenCalledWith('https://example.workos.com/authorize');
  });

  it('rejects a mismatched callback without calling the backend', async () => {
    store.set('trovan.staff.workos.transaction', JSON.stringify({ state: 'expected', verifier: 'verifier', expiresAt: Date.now() + 1000 }));
    await expect(completeStaffSignIn('code', 'wrong')).rejects.toThrow(/does not match/);
    expect(apiFetchResponse).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('accepts a staff token only after protected API verification', async () => {
    store.set('trovan.staff.workos.transaction', JSON.stringify({ state: 'expected', verifier: 'verifier', expiresAt: Date.now() + 1000 }));
    apiFetchResponse.mockResolvedValueOnce(response({ accessToken: 'staff-token' }));
    getAuthToken.mockReturnValue('staff-token');
    listStaffOrganizations.mockResolvedValueOnce({ organizations: [], nextCursor: null });
    await completeStaffSignIn('code', 'expected');
    expect(apiFetchResponse).toHaveBeenCalledWith('/api/auth/workos/staff/callback', {
      method: 'POST', body: JSON.stringify({ code: 'code', codeVerifier: 'verifier' }),
    });
    expect(setAuthToken).toHaveBeenCalledWith('staff-token');
    expect(listStaffOrganizations).toHaveBeenCalledOnce();
  });

  it('clears the token when the protected staff API denies access', async () => {
    store.set('trovan.staff.workos.transaction', JSON.stringify({ state: 'expected', verifier: 'verifier', expiresAt: Date.now() + 1000 }));
    apiFetchResponse.mockResolvedValueOnce(response({ accessToken: 'not-staff' }));
    getAuthToken.mockReturnValue('not-staff');
    listStaffOrganizations.mockRejectedValueOnce(new Error('Forbidden'));
    await expect(completeStaffSignIn('code', 'expected')).rejects.toThrow('Forbidden');
    expect(clearAuthToken).toHaveBeenCalled();
  });
});
