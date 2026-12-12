import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { apiFetch, clearAuthToken, getAuthToken, setAuthToken } from './apiClient';
import { getSessionRevision, protectCustomerCache } from './customerSessionBoundary';
import { logout, validateSessionState } from './api.session';

function setup() {
  const values = new Map<string, string>();
  const storage = { getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
  const target = Object.assign(new EventTarget(), { localStorage: storage, location: new URL('http://127.0.0.1:5300/jobs') });
  vi.stubGlobal('window', target);
  vi.stubGlobal('localStorage', storage);
  return { storage, target };
}
afterEach(() => { vi.unstubAllGlobals(); });

it('forgets a departing customer’s cached records on logout or replacement, including unfinished reads', async () => {
  const { target } = setup();
  const client = new QueryClient();
  const off = protectCustomerCache(client, target as unknown as Window);
  try {
    setAuthToken('synthetic-A');
    client.setQueryData(['jobs'], ['private-A']);
    let resolvePending!: (value: string) => void;
    const pending = client.fetchQuery({ queryKey: ['delayed'], queryFn: () => new Promise<string>(r => { resolvePending = r; }) });
    const observed = pending.catch(() => undefined);
    const before = getSessionRevision();
    setAuthToken('synthetic-A');
    expect(client.getQueryData(['jobs'])).toEqual(['private-A']);
    setAuthToken('synthetic-B');
    expect(getSessionRevision()).toBe(before + 1);
    expect(client.getQueryData(['jobs'])).toBeUndefined();
    resolvePending('private-A'); await observed;
    expect(client.getQueryData(['delayed'])).toBeUndefined();
    client.setQueryData(['jobs'], ['private-B']); clearAuthToken();
    expect(client.getQueryData(['jobs'])).toBeUndefined();
  } finally { off(); client.clear(); }
});

it('clears the mounted workspace for another tab’s credential change, not an unrelated preference', () => {
  const { target, storage } = setup();
  const clear = vi.fn();
  const off = protectCustomerCache({ clear }, target as unknown as Window);
  try {
    const notify = (key: string | null) => target.dispatchEvent(Object.assign(new Event('storage'),
      { storageArea: storage, key, oldValue: 'A', newValue: 'B' }));
    notify('theme'); expect(clear).not.toHaveBeenCalled();
    notify('authToken'); notify(null); expect(clear).toHaveBeenCalledTimes(2);
  } finally { off(); }
});

it.each([200, 401, 403])('discards a late %s response instead of returning A’s data or clearing B’s credential', async status => {
  setup(); setAuthToken('synthetic-A');
  let resolve!: (value: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { resolve = r; })));
  const oldRead = apiFetch('/api/jobs');
  setAuthToken('synthetic-B');
  resolve(Response.json({ data: ['A'] }, { status }));
  await expect(oldRead).rejects.toMatchObject({ status: 409 });
  expect(getAuthToken()).toBe('synthetic-B');
});

it.each(['validate', 'logout'])('a delayed prior-session %s failure cannot sign out its successor', async action => {
  setup(); setAuthToken('synthetic-A');
  let resolve!: (value: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { resolve = r; })));
  const old = action === 'validate' ? validateSessionState() : logout();
  setAuthToken('synthetic-B'); resolve(Response.json({}, { status: 401 }));
  await old;
  expect(getAuthToken()).toBe('synthetic-B');
});
