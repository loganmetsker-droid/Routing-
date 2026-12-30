import { isApiEnvelope } from '@shared/contracts';
import { sessionChanged } from './customerSessionBoundary';

export class ApiError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export const isAccessDeniedError = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 401 || error.status === 403);

export const shouldRetryApiQuery = (failureCount: number, error: unknown): boolean =>
  failureCount < 1 && !isAccessDeniedError(error);

export const AUTH_TOKEN_KEY = 'authToken';

const API_BASE_URL = (
  import.meta.env.VITE_REST_API_URL ||
  import.meta.env.VITE_API_URL ||
  'http://localhost:3000'
)
  .replace(/\/+$/, '')
  .replace(/\/api$/, '');

export function getApiBaseUrl(): string {
  return API_BASE_URL;
}

export function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(AUTH_TOKEN_KEY);
}

export function setAuthToken(token: string | null) {
  if (typeof window === 'undefined') return;
  if (getAuthToken() === (token || null)) return;
  if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
  else localStorage.removeItem(AUTH_TOKEN_KEY);
  sessionChanged();
}

export function clearAuthToken() {
  setAuthToken(null);
}

function buildHeaders(init: RequestInit = {}): Headers {
  const headers = new Headers(init.headers);
  const body = init.body;
  const isFormData =
    typeof FormData !== 'undefined' && body instanceof FormData;

  if (!headers.has('Content-Type') && !isFormData) {
    headers.set('Content-Type', 'application/json');
  }

  const token = getAuthToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  return headers;
}

async function parseResponseBody(response: Response) {
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return response.json().catch(() => undefined);
  }
  return response.text().catch(() => undefined);
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await apiFetchResponse(path, init);
  return (await parseResponseBody(response)) as T;
}

export async function apiFetchResponse(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  // The solver can spend 20 seconds building a road matrix and searching.
  // Allow bounded time for the API to persist the result, only on solve requests.
  const isPlanSolve = init.method?.toUpperCase() === 'POST' &&
    /^\/api\/route-plans\/(?:generate-draft|[^/?#]+\/reoptimize)$/.test(path);
  const timeoutMs = isPlanSolve ? 30_000 : Number(import.meta.env.VITE_API_TIMEOUT_MS || 12000);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Number.isFinite(timeoutMs) ? timeoutMs : 12000,
  );

  let response: Response;
  const requestToken = getAuthToken();
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers: buildHeaders(init),
      credentials: 'include',
      signal: controller.signal,
    });
  } catch (error: unknown) {
    clearTimeout(timer);
    if (error instanceof Error && error.name === 'AbortError') {
      if (isPlanSolve) {
        throw new ApiError('The planner did not respond in time. Reload the plan to check whether it was saved before optimizing again.', 408);
      }
      throw new ApiError('Request timed out. Backend may be unavailable.', 408);
    }
    throw new ApiError(
      'Unable to reach backend service. Check server and database status.',
      503,
      error,
    );
  }

  clearTimeout(timer);

  // Neither a late success nor an old 401 belongs to the replacement session.
  if (requestToken !== getAuthToken()) throw new ApiError('The active session changed. Retry this request.', 409);
  if (response.status === 401) {
    clearAuthToken();
  }

  if (!response.ok) {
    const body: unknown = await parseResponseBody(response);
    const envelopeMessage = response.status >= 400 && response.status < 500 &&
      isApiEnvelope(body) && body.data === null ? body.error?.message.trim() : undefined;
    const message =
      envelopeMessage || (typeof body === 'object' && body && 'message' in body
        ? String((body as { message?: unknown }).message)
        : `Request failed: ${response.status}`);
    throw new ApiError(message, response.status, body);
  }

  return response;
}
