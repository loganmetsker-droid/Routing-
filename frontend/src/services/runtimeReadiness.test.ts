import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRuntimeReadiness, workspaceRuntimeStatus } from './runtimeReadiness';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('workspace runtime status', () => {
  it('reads the backend readiness path through the configured API origin', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://app.example.test' }, setTimeout, clearTimeout });
    vi.stubEnv('VITE_REST_API_URL', 'https://api.example.test/api');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      status: 'ok', missingCritical: [], launchWarnings: [],
    }) });
    vi.stubGlobal('fetch', fetchMock);
    expect((await getRuntimeReadiness()).status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledWith('https://api.example.test/api/health/readiness',
      expect.objectContaining({ headers: { Accept: 'application/json' } }));
  });

  it('reports an HTTP 503 dependency failure and rejects an unrelated 404', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://app.example.test' }, setTimeout, clearTimeout });
    vi.stubEnv('VITE_REST_API_URL', 'https://api.example.test');
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, json: async () => ({
      status: 'error', missingCritical: ['database'], launchWarnings: [],
    }) }).mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    expect((await getRuntimeReadiness()).missingCritical).toEqual(['database']);
    await expect(getRuntimeReadiness()).rejects.toThrow('Readiness endpoint unavailable');
    expect(fetchMock.mock.calls.every(([url]) => url === 'https://api.example.test/api/health/readiness')).toBe(true);
  });
  it('never presents preview data as a live workspace', () => {
    expect(workspaceRuntimeStatus('preview')).toEqual({
      state: 'preview',
      label: 'Preview workspace',
      detail: 'Local synthetic data',
    });
  });

  it('surfaces failed critical dependencies', () => {
    expect(workspaceRuntimeStatus('live', {
      status: 'error',
      missingCritical: ['database', 'routingService'],
      launchWarnings: [],
      checkedAt: '2026-08-06T00:00:00.000Z',
    })).toMatchObject({
      state: 'degraded',
      label: 'Service degraded',
      detail: '2 critical dependencies unavailable',
    });
  });
});
