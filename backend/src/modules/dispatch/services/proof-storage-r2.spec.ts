import { createServer, type Server, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PROOF_UPLOAD_OPTIONS } from '../../../common/files/proof-upload-options';
import { ProofStorageService, R2_PROOF_REQUEST_TIMEOUT_MS } from './proof-storage.service';

const scope = { organizationId: 'org-r2-test', routeRunStopId: 'stop-r2-test' };
const key = `${scope.organizationId}/${scope.routeRunStopId}/123-12345678-1234-1234-1234-123456789abc-receipt.pdf`;
const uri = `r2://proof-tests/${key}`;
const maximum = PROOF_UPLOAD_OPTIONS.limits.fileSize;
const file = { ...scope, type: 'DOCUMENT' as const, originalName: 'receipt.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-synthetic-receipt') };
const cleanupTarget = { uri, metadata: {
  storageProvider: 'r2' as const, storageBucket: 'proof-tests', storageKey: key,
  originalName: 'receipt.pdf', mimeType: 'application/pdf', size: file.buffer.length,
  checksumSha256: 'synthetic-checksum',
} };

// Do not let a failed rejection assertion pretty-print a multi-megabyte buffer.
async function expectStorageFailure(promise: Promise<unknown>, message: RegExp) {
  const outcome = await promise.then(
    () => ({ rejected: false, message: '' }),
    error => ({ rejected: true, message: error instanceof Error ? error.message : '' }),
  );
  expect(outcome.rejected).toBe(true);
  expect(outcome.message).toMatch(message);
}

describe('R2 proof request bounds', () => {
  let servers: Server[];
  beforeEach(() => {
    servers = [];
    vi.stubEnv('STORAGE_MODE', 'r2');
    vi.stubEnv('R2_ENDPOINT', 'https://storage.example.test');
    vi.stubEnv('R2_BUCKET', 'proof-tests');
    vi.stubEnv('R2_ACCESS_KEY_ID', 'synthetic-key');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'synthetic-secret');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.all(servers.map(server => new Promise<void>(resolve => {
      server.closeAllConnections();
      server.close(() => resolve());
    })));
  });

  async function receiver(handler: RequestListener) {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('round-trips bytes through a real loopback receiver with a fresh service instance', async () => {
    const objects = new Map<string, Buffer>();
    let authorizedRequests = 0;
    const endpoint = await receiver(async (request, response) => {
      if (request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) authorizedRequests++;
      if (request.method === 'PUT') {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        objects.set(request.url!, Buffer.concat(chunks));
        response.writeHead(200).end();
      } else {
        const bytes = objects.get(request.url!);
        response.writeHead(bytes ? 200 : 404).end(bytes);
      }
    });
    vi.stubEnv('R2_ENDPOINT', endpoint);
    const stored = await new ProofStorageService().saveProofFile(file);
    const downloaded = await new ProofStorageService().readProofFile(stored.uri, stored.metadata, scope);
    expect(downloaded.body).toEqual(file.buffer);
    expect(downloaded.size).toBe(file.buffer.length);
    expect(stored.metadata.storageKey).toMatch(/^org-r2-test\/stop-r2-test\//);
    expect(authorizedRequests).toBe(2);
  });

  it('reserves an R2 key without a request and writes the same key only after reservation', async () => {
    const paths: string[] = [];
    const endpoint = await receiver(async (request, response) => {
      paths.push(request.url || '');
      expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      for await (const _chunk of request) { /* consume upload */ }
      response.writeHead(200).end();
    });
    vi.stubEnv('R2_ENDPOINT', endpoint);
    const storage = new ProofStorageService();
    const planned = storage.planProofFile(file);
    expect(paths).toEqual([]);
    await expect(storage.saveProofFile({ ...file, buffer: Buffer.from('other') }, planned))
      .rejects.toThrow('does not match its reserved object');
    expect(paths).toEqual([]);
    expect(await storage.saveProofFile(file, planned)).toEqual(planned);
    expect(paths).toEqual([expect.stringContaining(planned.metadata.storageKey)]);
  });

  it('checks exact R2 object presence with signed HEAD and never downloads proof bytes', async () => {
    const objects = new Map<string, Buffer>();
    const methods: string[] = [];
    const endpoint = await receiver(async (request, response) => {
      methods.push(request.method || '');
      expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      if (request.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        objects.set(request.url!, Buffer.concat(chunks));
        response.writeHead(200).end();
      } else if (request.method === 'HEAD') {
        response.writeHead(objects.has(request.url!) ? 200 : 404).end();
      } else response.writeHead(405).end();
    });
    vi.stubEnv('R2_ENDPOINT', endpoint);
    const storage = new ProofStorageService();
    const planned = storage.planProofFile(file);
    expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
    await storage.saveProofFile(file, planned);
    expect(await storage.checkProofObjectPresence(planned, scope)).toBe('present');
    expect(methods).toEqual(['HEAD', 'PUT', 'HEAD']);
  });

  it('does not mistake an R2 provider error for object absence', async () => {
    const endpoint = await receiver((_request, response) => response.writeHead(503).end());
    vi.stubEnv('R2_ENDPOINT', endpoint);
    await expect(new ProofStorageService().checkProofObjectPresence(cleanupTarget, scope))
      .rejects.toThrow('temporarily unavailable');
  });

  it('does not follow a presence-check redirect to another host', async () => {
    let forwarded = 0;
    const destination = await receiver((_request, response) => { forwarded++; response.writeHead(200).end(); });
    const source = await receiver((_request, response) => response.writeHead(307, { location: destination }).end());
    vi.stubEnv('R2_ENDPOINT', source);
    await expect(new ProofStorageService().checkProofObjectPresence(cleanupTarget, scope))
      .rejects.toThrow('temporarily unavailable');
    expect(forwarded).toBe(0);
  });

  it('deletes only the newly stored owned object with a signed bounded request', async () => {
    const objects = new Map<string, Buffer>();
    const methods: string[] = [];
    const endpoint = await receiver(async (request, response) => {
      methods.push(request.method || '');
      expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      if (request.method === 'PUT') {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        objects.set(request.url!, Buffer.concat(chunks));
        response.writeHead(200).end();
      } else if (request.method === 'DELETE') {
        objects.delete(request.url!);
        response.writeHead(204).end();
      } else response.writeHead(405).end();
    });
    vi.stubEnv('R2_ENDPOINT', endpoint);
    const storage = new ProofStorageService();
    const stored = await storage.saveProofFile(file);
    expect(objects.size).toBe(1);
    await storage.deleteProofFile(stored, scope);
    expect(objects.size).toBe(0);
    expect(methods).toEqual(['PUT', 'DELETE']);
  });

  it('rejects a foreign or mismatched cleanup target before a network request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const storage = new ProofStorageService();
    await expect(storage.deleteProofFile(cleanupTarget, { ...scope, organizationId: 'other-org' }))
      .rejects.toThrow('does not belong');
    await expect(storage.deleteProofFile({ ...cleanupTarget, uri: `r2://foreign/${key}` }, scope))
      .rejects.toThrow('bucket');
    await expect(storage.deleteProofFile({ ...cleanupTarget, metadata: {
      ...cleanupTarget.metadata, storageKey: `${scope.organizationId}/${scope.routeRunStopId}/123-12345678-1234-1234-1234-123456789abc-other.pdf`,
    } }, scope)).rejects.toThrow('match');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an oversized upload before calling storage', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    await expectStorageFailure(new ProofStorageService().saveProofFile({ ...file, buffer: Buffer.alloc(maximum + 1) }), /limit/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([String(maximum + 1), null, '1'])('rejects oversized streamed download with content-length %s', async length => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(maximum));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
      cancel() { cancelled = true; },
    });
    const response = new Response(body, { headers: length ? { 'content-length': length } : {} });
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      signal = init?.signal as AbortSignal;
      return response;
    });
    await expectStorageFailure(new ProofStorageService().readProofFile(uri, {}, scope), /limit/);
    expect(signal?.aborted).toBe(true);
    if (length === String(maximum + 1)) expect(cancelled).toBe(true);
    expect(response.body?.locked).toBe(false);
  });

  it('accepts an exactly-at-limit download', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(Buffer.alloc(maximum, 7)));
    const result = await new ProofStorageService().readProofFile(uri, {}, scope);
    expect(result.size).toBe(maximum);
    expect(Buffer.isBuffer(result.body)).toBe(true);
    expect((result.body as Buffer)[maximum - 1]).toBe(7);
  });

  it.each(['upload', 'download', 'health', 'cleanup'] as const)('rejects redirects without reaching the destination: %s', async operation => {
    let destinationRequests = 0;
    const destination = await receiver((_request, response) => {
      destinationRequests++;
      response.end('unexpected forwarded proof');
    });
    const source = await receiver((_request, response) => response.writeHead(307, { location: destination }).end());
    vi.stubEnv('R2_ENDPOINT', source);
    const storage = new ProofStorageService();
    if (operation === 'health') await expect(storage.checkR2Availability()).resolves.toBe(false);
    else if (operation === 'upload') await expect(storage.saveProofFile(file)).rejects.toThrow();
    else if (operation === 'cleanup') await expect(storage.deleteProofFile(cleanupTarget, scope)).rejects.toThrow();
    else await expect(storage.readProofFile(uri, {}, scope)).rejects.toThrow();
    expect(destinationRequests).toBe(0);
  });

  it.each(['upload', 'download', 'health', 'cleanup'] as const)('cancels unused response bodies: %s', async operation => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const response = new Response(body, { status: operation === 'download' ? 503 : 200 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const storage = new ProofStorageService();
    if (operation === 'health') await expect(storage.checkR2Availability()).resolves.toBe(true);
    else if (operation === 'upload') await storage.saveProofFile(file);
    else if (operation === 'cleanup') await storage.deleteProofFile(cleanupTarget, scope);
    else await expect(storage.readProofFile(uri, {}, scope)).rejects.toThrow();
    expect(cancelled).toBe(true);
  });

  it('returns false for malformed readiness configuration', async () => {
    vi.stubEnv('R2_ENDPOINT', 'not a URL');
    await expect(new ProofStorageService().checkR2Availability()).resolves.toBe(false);
  });

  it.each(['upload', 'download-headers', 'download-body', 'health', 'cleanup'] as const)('aborts stalled %s and releases the socket', async operation => {
    let received = false;
    let closed = false;
    const endpoint = await receiver((request, response) => {
      received = true;
      request.resume();
      response.on('close', () => { closed = true; });
      if (operation === 'download-body') {
        response.writeHead(200);
        response.write('partial proof');
      }
      // Other cases deliberately never return headers; afterEach closes the server.
    });
    vi.stubEnv('R2_ENDPOINT', endpoint);
    const realSetTimeout = globalThis.setTimeout;
    const deadlineTimers: ReturnType<typeof setTimeout>[] = [];
    const expectedDelay = operation === 'health' ? 3_000 : 30_000;
    expect(R2_PROOF_REQUEST_TIMEOUT_MS).toBe(30_000);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback, delay, ...args) => {
      const timer = realSetTimeout(callback, delay === expectedDelay ? 200 : delay, ...args);
      if (delay === expectedDelay) deadlineTimers.push(timer);
      return timer;
    }) as unknown as typeof setTimeout);
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const storage = new ProofStorageService();
    if (operation === 'health') await expect(storage.checkR2Availability()).resolves.toBe(false);
    else await expectStorageFailure(operation === 'upload'
      ? storage.saveProofFile(file)
      : operation === 'cleanup'
        ? storage.deleteProofFile(cleanupTarget, scope)
        : storage.readProofFile(uri, {}, scope), /temporarily unavailable/);
    expect(received).toBe(true);
    expect(deadlineTimers.length).toBeGreaterThan(0);
    expect(clear).toHaveBeenCalledWith(deadlineTimers[0]);
    await vi.waitFor(() => expect(closed).toBe(true));
  });

  it('releases the reader and redacts a stream failure', async () => {
    const response = new Response(new ReadableStream({
      start(controller) { controller.error(new Error('synthetic-private-object-key')); },
    }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expectStorageFailure(new ProofStorageService().readProofFile(uri, {}, scope), /^R2 proof storage is temporarily unavailable\. Please retry\.$/);
    expect(response.body?.locked).toBe(false);
  });

  it('does not wait for an untrusted cancellation callback', async () => {
    const response = new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }), { status: 503 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expectStorageFailure(new ProofStorageService().readProofFile(uri, {}, scope), /failed with 503/);
  });
});
