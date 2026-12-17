import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { fetchPinnedWebhook, preparePinnedWebhook } from './outbound-webhook-transport.util';
import { readResponseTextLimited } from './response-body.util';

describe('pinned webhook transport', () => {
  function fixture(status = 200, body = 'ok') {
    const request = vi.fn((url, options, onResponse) => {
      const req = new EventEmitter() as any;
      req.end = vi.fn(() => {
        const incoming = Object.assign(new PassThrough(), { statusCode: status, headers: { location: 'http://127.0.0.1/private' } });
        onResponse(incoming); incoming.end(body);
      });
      return req;
    });
    const lookup = vi.fn().mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }]).mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    return { request, lookup };
  }
  it('pins the validated address for every socket lookup and preserves original hostname/TLS checks', async () => {
    const f = fixture();
    const response = await fetchPinnedWebhook('https://hooks.example.test/path', { body: '{}' }, { NODE_ENV: 'production' }, f as any);
    const [url, options] = f.request.mock.calls[0];
    expect(url.hostname).toBe('hooks.example.test');
    expect(options).toMatchObject({ agent: false, rejectUnauthorized: true, method: 'POST', maxHeaderSize: 16384 });
    const callback = vi.fn(); options.lookup(url.hostname, {}, callback);
    expect(callback).toHaveBeenLastCalledWith(null, '8.8.8.8', 4);
    options.lookup(url.hostname, { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, [{ address: '8.8.8.8', family: 4 }]);
    expect(f.lookup).toHaveBeenCalledTimes(1);
    expect(await response.text()).toBe('ok');
  });
  it('does not follow redirects and revalidates replay destinations', async () => {
    const f = fixture(302);
    expect((await fetchPinnedWebhook('https://hooks.example.test/path', { body: '{}' }, { NODE_ENV: 'production' }, f as any)).status).toBe(302);
    expect(f.request).toHaveBeenCalledTimes(1);
    await expect(fetchPinnedWebhook('https://hooks.example.test/path', { body: '{}' }, { NODE_ENV: 'production' }, f as any)).rejects.toThrow('private');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('retains bounded response capture and abort signals', async () => {
    const f = fixture(200, 'x'.repeat(10000)); const controller = new AbortController();
    const response = await fetchPinnedWebhook('https://hooks.example.test/path', { body: '{}', signal: controller.signal }, { NODE_ENV: 'production' }, f as any);
    expect(f.request.mock.calls[0][1].signal).toBe(controller.signal);
    expect(await readResponseTextLimited(response, 1024)).toMatchObject({ truncated: true });
    controller.abort();
    await expect(fetchPinnedWebhook('https://8.8.8.8/path', { body: '{}', signal: controller.signal }, { NODE_ENV: 'production' }, f as any)).rejects.toThrow('aborted');
  });
  it('separates the request-sent boundary from a slow receiver response', async () => {
    let releaseResponse!: () => void;
    const request = vi.fn((_url, _options, onResponse) => {
      const req = new EventEmitter() as any;
      req.end = vi.fn(() => {
        req.emit('finish');
        releaseResponse = () => {
          const incoming = Object.assign(new PassThrough(), { statusCode: 204, headers: {} });
          onResponse(incoming); incoming.end();
        };
      });
      return req;
    });
    const start = await preparePinnedWebhook('https://hooks.example.test/path',
      { NODE_ENV: 'production' }, { lookup: async () => [{ address: '8.8.8.8', family: 4 }], request } as any);
    const flight = start({ body: '{}' });
    await expect(flight.sent).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    releaseResponse();
    await expect(flight.response).resolves.toMatchObject({ status: 204 });
  });
  it('rejects both send and response when request construction fails synchronously', async () => {
    const start = await preparePinnedWebhook('https://hooks.example.test/path',
      { NODE_ENV: 'production' }, {
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        request: () => { throw new Error('synthetic request failure'); },
      } as any);
    const flight = start({ body: '{}' });
    await expect(flight.sent).rejects.toThrow('synthetic request failure');
    await expect(flight.response).rejects.toThrow('synthetic request failure');
  });
});
