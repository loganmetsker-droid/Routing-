import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { sessionChanged } from '../../services/customerSessionBoundary';
import { proofRetry } from './proofRetry';
import { addRouteRunStopProof, addRouteRunStopProofFile } from './api/routeRunsApi';

const values = new Map<string, string>();
const fetcher = vi.fn();
const live = () => proofRetry('stop', 'route', 'driver', 'org');
const refresh = vi.fn(async () => true);
const answer = (status: string, proofId: string | null = null) => Response.json({ data: { status, proofId } });

beforeEach(() => {
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  values.clear();
  vi.unstubAllGlobals();
  fetcher.mockReset();
  refresh.mockClear();
});

test('lost acknowledgement reconciles after reload without a second POST or storing the attachment', async () => {
  const send = vi.fn().mockRejectedValue(new Error('connection lost'));
  await expect(live().run('DOCUMENT', send, refresh)).rejects.toThrow('connection lost');
  expect([...values.values()]).toEqual([send.mock.calls[0][0]]);
  fetcher.mockResolvedValueOnce(answer('completed', 'proof'));
  expect(await live().reconcile(refresh)).toBe('DOCUMENT');
  expect(refresh).toHaveBeenCalledWith('proof');
  expect(send).toHaveBeenCalledTimes(1);
  expect(values.size).toBe(0);
});

test('lost before commit reuses action and timestamp on manual retry; new intent gets a new key', async () => {
  const controller = live();
  const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true);
  await expect(controller.run('SIGNATURE', send, refresh)).rejects.toThrow('offline');
  fetcher.mockResolvedValueOnce(answer('missing'));
  await controller.run('SIGNATURE', send, refresh);
  await controller.run('SIGNATURE', send, refresh);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(send.mock.calls[2][0]).not.toBe(send.mock.calls[0][0]);
});

test('pending, conflicting, malformed or unavailable readback never triggers another write', async () => {
  const send = vi.fn().mockRejectedValue(new Error('offline'));
  await expect(live().run('BOL', send, refresh)).rejects.toThrow();
  for (const reply of [answer('pending'), answer('missing', 'unexpected'), answer('completed'), new Response('', { status: 403 })]) {
    fetcher.mockResolvedValueOnce(reply);
    await expect(live().run('BOL', send, refresh)).rejects.toThrow();
  }
  fetcher.mockResolvedValueOnce(answer('missing'));
  await expect(live().run('DOCUMENT', send, refresh)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(values.size).toBe(1);
  expect(proofRetry('stop', 'route', 'other', 'org').pending()).toBeUndefined();
  expect(proofRetry('stop', 'route', 'driver', 'new').pending()).toBeUndefined();
});

test('double taps and a session switch during a receipt check do not submit', async () => {
  const controller = live();
  const send = vi.fn().mockRejectedValue(new Error('offline'));
  await expect(controller.run('BOL', send, refresh)).rejects.toThrow();
  fetcher.mockResolvedValueOnce(answer('missing'));
  const inFlight = controller.run('BOL', send, refresh);
  expect(await controller.run('BOL', send, refresh)).toBe(false);
  sessionChanged();
  await expect(inFlight).rejects.toThrow(/session changed/i);
  expect(send).toHaveBeenCalledTimes(1);
});

test.each(['DOCUMENT', 'BOL', 'SIGNATURE'] as const)('late %s receipt is not a new submission', async kind => {
  const controller = live();
  const prior = vi.fn().mockRejectedValueOnce(new Error('lost response'));
  const next = vi.fn().mockResolvedValue(true);
  await expect(controller.run(kind, prior, refresh)).rejects.toThrow('lost response');
  fetcher.mockResolvedValueOnce(answer('missing'));
  expect(await controller.reconcile(refresh)).toBe('missing');

  // The earlier action commits after the first check but before the next selection.
  fetcher.mockResolvedValueOnce(answer('completed', 'prior-proof'));
  const result = await controller.run(kind, next, refresh);
  expect(refresh).toHaveBeenCalledWith('prior-proof');
  expect(next).not.toHaveBeenCalled();
  expect(result).toBe('recovered');
  expect(controller.pending()).toBeUndefined();

  // An explicit second submission must still be possible.
  expect(await controller.run(kind, next, refresh)).toBe('sent');
  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]).not.toBe(prior.mock.calls[0][0]);
});

test('both wire formats transmit the supplied action ID', async () => {
  const actionId = crypto.randomUUID();
  fetcher.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ proof: { id: 'proof' } }));
  await addRouteRunStopProof('stop', { type: 'SIGNATURE', uri: 'inline-signature', actionId });
  await addRouteRunStopProofFile('stop', { type: 'DOCUMENT', file: new File(['pdf'], 'test.pdf'), actionId });
  expect(JSON.parse(fetcher.mock.calls[0][1].body).actionId).toBe(actionId);
  expect(fetcher.mock.calls[1][1].body.get('actionId')).toBe(actionId);
});
