import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAuthSession,
  setAuthToken,
  validateSessionState,
  getWorkosAuthorizeUrl,
  completeWorkosCallback,
  logout,
  getAuthSessions,
  isAuthBypassed,
} from './api.session';

function createStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(() => store.clear()),
  };
}

const mockSessionResponse = {
  data: {
    user: {
      id: 'user-1',
      email: 'operator@trovan.local',
      role: 'dispatcher',
      roles: ['DISPATCHER'],
    },
  },
  meta: {},
  error: null,
};

describe('auth session validation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    const storage = createStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', createStorage());
    vi.stubGlobal('window', {
      localStorage: storage,
      location: new URL('http://127.0.0.1:5194/dashboard'),
    } as unknown as Window & typeof globalThis);
  });

  afterEach(() => {
    clearAuthSession();
    vi.unstubAllGlobals();
  });

  it.each([408, 429, 503])(
    'keeps a valid token during transient auth status %s',
    async (status) => {
      setAuthToken('valid-token');
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ message: 'Session check unavailable' }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );

      await expect(validateSessionState()).resolves.toEqual(
        expect.objectContaining({ status: 'transient' }),
      );
      expect(localStorage.getItem('authToken')).toBe('valid-token');
    },
  );

  it.each([401, 403])('clears the token for strict auth status %s', async (status) => {
    setAuthToken('invalid-token');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: 'Auth rejected' }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    await expect(validateSessionState()).resolves.toEqual(
      expect.objectContaining({ status: 'invalid' }),
    );
    expect(localStorage.getItem('authToken')).toBeNull();
  });

  it('confirms a valid session when /api/auth/me succeeds', async () => {
    setAuthToken('valid-token');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(mockSessionResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    await expect(validateSessionState()).resolves.toEqual(
      expect.objectContaining({ status: 'valid' }),
    );
    expect(localStorage.getItem('authToken')).toBe('valid-token');
  });

  it('requires a real session for a production preview link', async () => {
    const storage = window.localStorage;
    vi.stubGlobal('window', {
      localStorage: storage,
      location: new URL('https://trytrovan.com/dashboard?workspaceMode=preview'),
      __TROVAN_LOCAL_DEMO_PREVIEW__: true,
    } as unknown as Window & typeof globalThis);
    setAuthToken('preview-auth-bypass');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: 'Auth rejected' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    expect(isAuthBypassed()).toBe(false);
    await expect(validateSessionState()).resolves.toEqual(
      expect.objectContaining({ status: 'invalid' }),
    );
    expect(fetchMock).toHaveBeenCalled();
    expect(storage.getItem('authToken')).toBeNull();
  });

  it('binds the callback to a one-use browser transaction and sends the PKCE verifier', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ url: 'https://example.test/authorize' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ accessToken: 'new-token', user: mockSessionResponse.data.user })));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getWorkosAuthorizeUrl()).resolves.toBe('https://example.test/authorize');
    const transaction = JSON.parse(sessionStorage.getItem('trovan.workos.transaction')!);
    expect(transaction.state).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    expect(transaction.verifier).not.toBe(transaction.state);
    expect(String(fetchMock.mock.calls[0][0])).toContain('codeChallenge=');
    await completeWorkosCallback('code', undefined, transaction.state);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ codeVerifier: transaction.verifier, state: transaction.state });
    expect(localStorage.getItem('authToken')).toBe('new-token');
    await expect(completeWorkosCallback('code', undefined, transaction.state)).rejects.toThrow('expired');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['missing', 'mismatched', 'expired', 'different-browser'])('rejects %s callbacks before code exchange', async (scenario) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    if (scenario !== 'different-browser') sessionStorage.setItem('trovan.workos.transaction', JSON.stringify({ state: 'expected', verifier: 'a'.repeat(43), expiresAt: Date.now() + (scenario === 'expired' ? -1 : 60000) }));
    await expect(completeWorkosCallback('code', undefined, scenario === 'missing' ? undefined : scenario === 'mismatched' ? 'other' : 'expected')).rejects.toThrow('expired');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('trovan.workos.transaction')).toBeNull();
  });

  it('clears browser credentials but reports unconfirmed logout on network failure', async () => {
    setAuthToken('old-token');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(logout()).rejects.toThrow('revocation could not be confirmed');
    expect(localStorage.getItem('authToken')).toBeNull();
  });

  it.each(['items', 'sessions'])('reads %s session envelopes', async (key) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { [key]: [{ id: 'session-1', current: true }] } }))));
    await expect(getAuthSessions()).resolves.toEqual([expect.objectContaining({ id: 'session-1', current: true })]);
  });

  it('accepts a confirmed empty list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { items: [] } }))));
    await expect(getAuthSessions()).resolves.toEqual([]);
  });

  it.each([null, {}, { data: {} }, { data: { items: null, sessions: [] } }, { data: { items: [{}] } }, { data: { items: [null] } }, { data: { items: [] }, error: { message: 'Denied' } }])('rejects malformed session list %j', async (payload) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(payload))));
    await expect(getAuthSessions()).rejects.toThrow('could not be verified');
  });

  it.each([401, 403, 503])('does not treat HTTP %s as no sessions', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status })));
    await expect(getAuthSessions()).rejects.toThrow();
  });
});
