import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  isAccessDeniedError,
  shouldRetryApiQuery,
  apiFetch,
  clearAuthToken,
  setAuthToken,
} from './apiClient';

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

describe('apiClient', () => {
  it('distinguishes explicit access denial from outages and generic errors', () => {
    expect(isAccessDeniedError(new ApiError('Unauthorized', 401))).toBe(true);
    expect(isAccessDeniedError(new ApiError('Forbidden', 403))).toBe(true);
    for (const status of [400, 404, 408, 409, 422, 429, 500, 503]) {
      expect(isAccessDeniedError(new ApiError('Other failure', status))).toBe(false);
    }
    expect(isAccessDeniedError(new Error('Forbidden'))).toBe(false);
    expect(isAccessDeniedError(null)).toBe(false);
  });
  it('does not retry access denial while retaining one retry for transient failures', () => {
    expect(shouldRetryApiQuery(0, new ApiError('Unauthorized', 401))).toBe(false);
    expect(shouldRetryApiQuery(0, new ApiError('Forbidden', 403))).toBe(false);
    expect(shouldRetryApiQuery(0, new ApiError('Unavailable', 503))).toBe(true);
    expect(shouldRetryApiQuery(1, new ApiError('Unavailable', 503))).toBe(false);
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('window', {} as Window & typeof globalThis);
    vi.stubGlobal('localStorage', createStorage());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    clearAuthToken();
  });

  function delayedResponse(delayMs: number) {
    vi.useFakeTimers();
    vi.stubEnv('VITE_API_TIMEOUT_MS', '12000');
    const send = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ status: 'ready' })), delayMs);
      init.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }));
    vi.stubGlobal('fetch', send);
    return send;
  }

  it.each(['/api/route-plans/generate-draft', '/api/route-plans/plan-1/reoptimize'])(
    'waits for a valid slow planner reply exactly once: %s', async path => {
      const send = delayedResponse(21_000);
      const result = apiFetch(path, { method: 'POST' }).catch(error => error);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await result).toEqual({ status: 'ready' });
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('does not silently retry a solve or imply it failed when the response deadline expires', async () => {
    const send = delayedResponse(31_000);
    const result = apiFetch('/api/route-plans/a/reoptimize', { method: 'POST' }).catch(error => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(send.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(await result).toMatchObject({ status: 408, message: expect.stringMatching(/reload.*before/i) });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects a late planner reply when the active session changed', async () => {
    delayedResponse(17_000);
    setAuthToken('first-synthetic');
    const result = apiFetch('/api/route-plans/generate-draft', { method: 'POST' }).catch(error => error);
    await vi.advanceTimersByTimeAsync(13_000);
    setAuthToken('replacement-synthetic');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await result).toMatchObject({ status: 409 });
  });

  it.each([
    ['GET', '/api/route-plans/a/reoptimize'],
    ['POST', '/api/route-plans/a/publish'],
    ['POST', '/api/route-runs/a/dispatch'],
    ['POST', '/api/auth/login'],
  ])('retains the configured deadline on %s %s', async (method, path) => {
    const send = delayedResponse(14_000);
    vi.stubEnv('VITE_API_TIMEOUT_MS', '8000');
    const result = apiFetch(path, { method }).catch(error => error);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(send.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(await result).toMatchObject({ status: 408 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('adds bearer auth and credentials to authenticated requests', async () => {
    setAuthToken('token-123');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const data = await apiFetch<{ ok: boolean }>('/api/dispatch/routes');

    expect(data).toEqual({ ok: true });
    const [, init] = fetchMock.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer token-123');
    expect(init?.credentials).toBe('include');
  });

  it('throws ApiError with parsed response details on failure', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: 'Insufficient permissions' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiFetch('/api/dispatch/routes/route-1/start')).rejects.toEqual(
      expect.objectContaining<ApiError>({
        name: 'ApiError',
        message: 'Insufficient permissions',
        status: 403,
      }),
    );
  });

  it('keeps the validation message from the real Nest error envelope', async () => {
    const envelope = {
      data: null,
      meta: { request_id: 'synthetic-job-400', timestamp: '2030-01-02T15:00:00.000Z', warnings: [] },
      error: { code: 'Bad Request', message: 'Time window end must be after time window start' },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      Response.json(envelope, { status: 400 }),
    ));
    await expect(apiFetch('/api/jobs', { method: 'POST' })).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      message: envelope.error.message,
      details: envelope,
    });
  });

  it('does not use a forged envelope or promote a wrapped server fault to customer copy', async () => {
    const meta = { request_id: 'synthetic-job-fault', timestamp: '2030-01-02T15:00:00.000Z', warnings: [] };
    const error = { code: 'INTERNAL_ERROR', message: 'Synthetic internal diagnostics' };
    const stub = vi.fn()
      .mockResolvedValueOnce(Response.json({ error }, { status: 422 }))
      .mockResolvedValueOnce(Response.json({ data: null, meta, error }, { status: 500 }));
    vi.stubGlobal('fetch', stub);
    await expect(apiFetch('/api/jobs')).rejects.toMatchObject({ message: 'Request failed: 422', status: 422 });
    await expect(apiFetch('/api/jobs')).rejects.toMatchObject({ message: 'Request failed: 500', status: 500 });
  });
});
