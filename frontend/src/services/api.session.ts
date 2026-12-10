import { unwrapApiData } from '@shared/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from './queryKeys';
import {
  ApiError,
  apiFetchResponse,
  clearAuthToken as clearStoredAuthToken,
  getAuthToken as getStoredAuthToken,
  setAuthToken as setStoredAuthToken,
} from './apiClient';
import {
  isRecord,
  type AuthConfigurationRecord,
  type AuthSessionRecord,
} from './api.types';
import { getTrovanDataMode, usesPreviewDataMode } from './dataMode';

const AUTH_BYPASS_TOKEN = 'preview-auth-bypass';
const AUTH_PREVIEW_USER_KEY = 'trovan-preview-auth-user';
const PREVIEW_DRIVER_EMAIL = 'anna.quinn@trovan.local';

export type ApiRequestOptions = RequestInit & {
  skipAuth?: boolean;
};

export type AuthUser = {
  id: string;
  email: string;
  role: string;
  roles?: string[];
  authProvider?: string;
  organizationId?: string;
  organizationSlug?: string;
  membershipId?: string;
  sessionId?: string;
};

export type LoginResponse = {
  accessToken: string;
  expiresIn: string;
  sessionId?: string;
  user: AuthUser;
};

export type SessionValidationState = {
  status: 'valid' | 'invalid' | 'transient';
  error?: unknown;
};

const getAuthToken = (): string | null => getStoredAuthToken();

export function isDriverOnlyAuthUser(
  user?: Pick<AuthUser, 'role' | 'roles'> | null,
) {
  const roles = (user?.roles?.length ? user.roles : [user?.role || ''])
    .map((role) => String(role).trim().toUpperCase())
    .filter(Boolean);
  return (
    roles.includes('DRIVER') &&
    !roles.some((role) =>
      ['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER'].includes(role),
    )
  );
}

const shouldUseDriverPreviewUser = (email?: string | null) => {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (normalizedEmail.includes('driver')) return true;
  if (normalizedEmail === PREVIEW_DRIVER_EMAIL) return true;
  return (
    typeof window !== 'undefined' &&
    (window.location.pathname === '/driver' ||
      window.location.pathname.startsWith('/driver/'))
  );
};

const makePreviewUser = (email?: string | null): AuthUser => {
  if (shouldUseDriverPreviewUser(email)) {
    return {
      id: 'preview-driver-user',
      email: PREVIEW_DRIVER_EMAIL,
      role: 'driver',
      roles: ['DRIVER'],
      authProvider: 'local-config',
      organizationId: 'preview-org',
      sessionId: 'preview-session',
    };
  }

  return {
    id: 'preview-user',
    email: email || 'preview@trovan.local',
    role: 'dispatcher',
    roles: ['DISPATCHER'],
    authProvider: 'local-config',
    organizationId: 'preview-org',
    sessionId: 'preview-session',
  };
};

const persistPreviewUser = (user: AuthUser) => {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(AUTH_PREVIEW_USER_KEY, JSON.stringify(user));
};

const readPreviewUser = (): AuthUser | null => {
  if (typeof window === 'undefined') return null;
  const raw = window.localStorage.getItem(AUTH_PREVIEW_USER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AuthUser>;
    if (typeof parsed.email !== 'string') return null;
    return {
      id: typeof parsed.id === 'string' ? parsed.id : 'preview-user',
      email: parsed.email,
      role: typeof parsed.role === 'string' ? parsed.role : 'dispatcher',
      roles: Array.isArray(parsed.roles)
        ? parsed.roles.filter((role): role is string => typeof role === 'string')
        : undefined,
      authProvider:
        typeof parsed.authProvider === 'string'
          ? parsed.authProvider
          : 'local-config',
      organizationId:
        typeof parsed.organizationId === 'string'
          ? parsed.organizationId
          : 'preview-org',
      organizationSlug:
        typeof parsed.organizationSlug === 'string'
          ? parsed.organizationSlug
          : undefined,
      membershipId:
        typeof parsed.membershipId === 'string' ? parsed.membershipId : undefined,
      sessionId:
        typeof parsed.sessionId === 'string' ? parsed.sessionId : 'preview-session',
    };
  } catch {
    return null;
  }
};

const normalizeAuthConfig = (value: unknown): AuthConfigurationRecord => {
  const record = isRecord(value) ? value : {};
  const workos = isRecord(record.workos) ? record.workos : {};
  return {
    enabled: record.enabled === true,
    configured: record.configured === true,
    localLoginAllowed: record.localLoginAllowed === true,
    preferredProvider:
      record.preferredProvider === 'workos' ? 'workos' : 'local-config',
    workos: {
      apiKeyConfigured: workos.apiKeyConfigured === true,
      authkitDomain:
        typeof workos.authkitDomain === 'string' ? workos.authkitDomain : null,
      clientIdConfigured: workos.clientIdConfigured === true,
      connectionIdConfigured: Boolean(workos.connectionIdConfigured),
      mfaManagedByProvider: Boolean(workos.mfaManagedByProvider),
      redirectUri:
        typeof workos.redirectUri === 'string' ? workos.redirectUri : null,
      ssoReady: Boolean(workos.ssoReady),
    },
  };
};

const normalizeAuthSession = (value: unknown): AuthSessionRecord => {
  const record = isRecord(value) ? value : {};
  return {
    id: typeof record.id === 'string' ? record.id : 'unknown-session',
    email: typeof record.email === 'string' ? record.email : 'unknown',
    authProvider:
      typeof record.authProvider === 'string'
        ? record.authProvider
        : 'local-config',
    providerSessionId:
      typeof record.providerSessionId === 'string'
        ? record.providerSessionId
        : null,
    current: Boolean(record.current),
    roles: Array.isArray(record.roles)
      ? record.roles.filter((item): item is string => typeof item === 'string')
      : [],
    userAgent:
      typeof record.userAgent === 'string' ? record.userAgent : null,
    ipAddress:
      typeof record.ipAddress === 'string' ? record.ipAddress : null,
    lastSeenAt:
      typeof record.lastSeenAt === 'string' ? record.lastSeenAt : null,
    revokedAt:
      typeof record.revokedAt === 'string' ? record.revokedAt : null,
    createdAt:
      typeof record.createdAt === 'string' ? record.createdAt : undefined,
    updatedAt:
      typeof record.updatedAt === 'string' ? record.updatedAt : undefined,
  };
};

export const isAuthBypassed = () => usesPreviewDataMode(getTrovanDataMode());

export const setAuthToken = (token: string | null) => {
  setStoredAuthToken(token);
};

export const clearAuthSession = () => {
  clearStoredAuthToken();
  if (typeof window !== 'undefined') {
    window.localStorage.removeItem(AUTH_PREVIEW_USER_KEY);
  }
};

export const isAuthenticated = () =>
  isAuthBypassed() || Boolean(getAuthToken());

export const apiFetch = async (
  path: string,
  options: ApiRequestOptions = {},
) => {
  if (options.skipAuth) {
    const headers = new Headers(options.headers);
    headers.set('Authorization', '');
    return apiFetchResponse(path, {
      ...(() => {
        const { skipAuth, ...rest } = options;
        return rest;
      })(),
      headers,
    });
  }

  const { skipAuth, ...rest } = options;
  return apiFetchResponse(path, rest);
};

export const getAuthConfig = async (): Promise<AuthConfigurationRecord> => {
  if (isAuthBypassed()) {
    return {
      enabled: false,
      configured: false,
      localLoginAllowed: true,
      preferredProvider: 'local-config',
      workos: {
        apiKeyConfigured: false,
        authkitDomain: null,
        clientIdConfigured: false,
        connectionIdConfigured: false,
        mfaManagedByProvider: false,
        redirectUri: null,
        ssoReady: false,
      },
    };
  }

  const response = await apiFetch('/api/auth/config', {
    skipAuth: true,
  });
  const payload = unwrapApiData<{ auth?: unknown }>(await response.json());
  return normalizeAuthConfig(payload.auth);
};

export const getWorkosAuthorizeUrl = async (
  organizationId?: string,
): Promise<string | null> => {
  const searchParams = new URLSearchParams();
  const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const state = encode(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  sessionStorage.setItem('trovan.workos.transaction', JSON.stringify({ state, verifier, expiresAt: Date.now() + 600_000 }));
  searchParams.set('state', state);
  searchParams.set('codeChallenge', challenge);
  if (organizationId) {
    searchParams.set('organizationId', organizationId);
  }
  const response = await apiFetch(
    `/api/auth/workos/authorize-url${
      searchParams.toString() ? `?${searchParams.toString()}` : ''
    }`,
    { skipAuth: true },
  );
  const payload = unwrapApiData<{ url?: unknown }>(await response.json());
  return typeof payload.url === 'string' ? payload.url : null;
};

export const beginWorkosLogin = async (organizationId?: string) => {
  const url = await getWorkosAuthorizeUrl(organizationId);
  if (!url) {
    throw new Error('WorkOS AuthKit is not configured for this environment.');
  }
  if (typeof window !== 'undefined') {
    window.location.assign(url);
  }
};

export const login = async (
  email: string,
  password: string,
): Promise<LoginResponse> => {
  if (isAuthBypassed()) {
    const user = makePreviewUser(email);
    const response = {
      accessToken: AUTH_BYPASS_TOKEN,
      expiresIn: 'preview-session',
      sessionId: 'preview-session',
      user,
    };
    setAuthToken(response.accessToken);
    persistPreviewUser(user);
    return response;
  }

  const response = await apiFetch('/api/auth/login', {
    method: 'POST',
    skipAuth: true,
    body: JSON.stringify({ email, password }),
  });
  const payload = await response.json();
  const data = unwrapApiData<LoginResponse>(payload);
  if (data?.accessToken) {
    setAuthToken(data.accessToken);
  }
  return data;
};

export const completeWorkosCallback = async (
  code: string,
  invitationToken?: string,
  state?: string | null,
): Promise<LoginResponse> => {
  const raw = sessionStorage.getItem('trovan.workos.transaction');
  sessionStorage.removeItem('trovan.workos.transaction');
  let transaction: { state?: string; verifier?: string; expiresAt?: number } = {};
  try { transaction = raw ? JSON.parse(raw) : {}; } catch { /* Invalid transactions fail closed. */ }
  if (!state || state !== transaction.state || !transaction.verifier || !transaction.expiresAt || transaction.expiresAt <= Date.now()) {
    throw new Error('Sign-in request expired or does not match this browser. Please start sign-in again.');
  }
  const response = await apiFetch('/api/auth/workos/callback', {
    method: 'POST',
    skipAuth: true,
    body: JSON.stringify({ code, invitationToken, state, codeVerifier: transaction.verifier }),
  });
  const payload = await response.json();
  const data = unwrapApiData<LoginResponse>(payload);
  if (data?.accessToken) {
    setAuthToken(data.accessToken);
  }
  return data;
};

export const getSession = async (): Promise<{ user: AuthUser }> => {
  if (isAuthBypassed()) {
    return {
      user: readPreviewUser() ?? makePreviewUser(),
    };
  }

  const response = await apiFetch('/api/auth/me');
  return unwrapApiData<{ user: AuthUser }>(await response.json());
};

export const getAuthSessions = async (): Promise<AuthSessionRecord[]> => {
  const response = await apiFetch('/api/auth/sessions');
  const raw: unknown = await response.json();
  const payload = unwrapApiData<unknown>(raw);
  const items = Array.isArray(payload) ? payload
    : isRecord(payload) ? ('items' in payload ? payload.items : payload.sessions) : undefined;
  if ((isRecord(raw) && raw.error) || !Array.isArray(items) || items.some(
    (item) => !isRecord(item) || typeof item.id !== 'string' || !item.id.trim(),
  )) {
    throw new Error('Session list could not be verified. Please retry.');
  }
  return items.map(normalizeAuthSession);
};

export const revokeAuthSession = async (sessionId: string) => {
  const response = await apiFetch(`/api/auth/sessions/${sessionId}`, {
    method: 'DELETE',
  });
  return unwrapApiData<{ session?: unknown }>(await response.json());
};

export const getLogoutUrl = async (): Promise<string | null> => {
  const response = await apiFetch('/api/auth/logout', { method: 'POST' });
  const payload = unwrapApiData<{ url?: unknown }>(await response.json());
  return typeof payload.url === 'string' ? payload.url : null;
};

export const logout = async (): Promise<void> => {
  const startingToken = getAuthToken();
  let redirectUrl: string | null = null;
  try {
    redirectUrl = await getLogoutUrl();
  } catch {
    if (getAuthToken() !== startingToken && getAuthToken() !== null) return;
    clearAuthSession();
    throw new Error('This browser was signed out, but server session revocation could not be confirmed. Sign in again to review and revoke your sessions.');
  }

  if (getAuthToken() !== startingToken) return;
  clearAuthSession();

  if (redirectUrl && typeof window !== 'undefined') {
    window.location.assign(redirectUrl);
  }
};

export const validateSession = async (): Promise<boolean> => {
  const state = await validateSessionState();
  return state.status !== 'invalid';
};

export const validateSessionState = async (): Promise<SessionValidationState> => {
  if (isAuthBypassed()) return { status: 'valid' };
  if (!isAuthenticated()) return { status: 'invalid' };

  const startingToken = getAuthToken();
  try {
    await getSession();
    if (startingToken !== getAuthToken()) return { status: 'invalid' };
    return { status: 'valid' };
  } catch (error) {
    if (startingToken !== getAuthToken()) return { status: 'invalid', error };
    if (error instanceof ApiError) {
      if (error.status === 401 || error.status === 403) {
        clearAuthSession();
        return { status: 'invalid', error };
      }

      if (error.status === 408 || error.status === 429 || error.status >= 500) {
        return { status: 'transient', error };
      }
    }

    clearAuthSession();
    return { status: 'invalid', error };
  }
};

export const useAuthConfigQuery = () =>
  useQuery({
    queryKey: queryKeys.authConfig,
    queryFn: getAuthConfig,
    retry: false,
    staleTime: 30_000,
  });

export const useAuthSessionsQuery = () =>
  useQuery({
    queryKey: queryKeys.authSessions,
    queryFn: getAuthSessions,
    enabled: !isAuthBypassed(),
  });

export const useRevokeAuthSessionMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: revokeAuthSession,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.authSessions });
    },
  });
};
