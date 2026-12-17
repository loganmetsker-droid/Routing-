import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './apiClient';
import { apiFetch } from './api.session';
import { setLatestOptimizerHealth } from './dispatchShared';
import { getDispatchOptimizerHealthLive } from './dispatchLiveOptimizerApi';

vi.mock('./api.session', () => ({ apiFetch: vi.fn() }));
vi.mock('./dispatchShared', () => ({ setLatestOptimizerHealth: vi.fn() }));
const health = { status: 'healthy', circuitOpen: false, consecutiveFailures: 0, lastCheckedAt: '2026-09-15T00:00:00Z' };

describe('live optimizer health', () => {
  beforeEach(() => vi.resetAllMocks());
  it.each([health, { data: health }])('accepts a valid direct or enveloped result', async payload => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify(payload)));
    await expect(getDispatchOptimizerHealthLive()).resolves.toEqual(health);
    expect(setLatestOptimizerHealth).toHaveBeenCalledWith(health);
  });
  it.each([null, {}, { status: 'unknown' }])('rejects malformed health without refreshing the cache', async payload => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify(payload)));
    await expect(getDispatchOptimizerHealthLive()).rejects.toMatchObject({ status: 502 });
    expect(setLatestOptimizerHealth).not.toHaveBeenCalled();
  });
  it.each([401, 403, 503])('propagates HTTP %s instead of returning old health', async status => {
    const error = new ApiError('Synthetic failure', status);
    vi.mocked(apiFetch).mockRejectedValue(error);
    await expect(getDispatchOptimizerHealthLive()).rejects.toBe(error);
    expect(setLatestOptimizerHealth).not.toHaveBeenCalled();
  });
});
