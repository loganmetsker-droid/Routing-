import { mkdtemp, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProofStorageService } from './proof-storage.service';

describe('proof storage ownership', () => {
  const scope = { organizationId: 'org-a', routeRunStopId: 'stop-a' };
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'trovan-proof-test-'));
    vi.stubEnv('PROOF_STORAGE_DIR', root);
    vi.stubEnv('STORAGE_MODE', 'local');
    vi.stubEnv('R2_ENDPOINT', '');
    vi.stubEnv('CLOUDFLARE_R2_ENDPOINT', '');
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

  it('round-trips an uploaded file only under its organization and stop', async () => {
    const storage = new ProofStorageService();
    const saved = await storage.saveProofFile({ ...scope, type: 'DOCUMENT', originalName: 'receipt.pdf', buffer: Buffer.from('test receipt') });
    const downloaded = await storage.readProofFile(saved.uri, saved.metadata, scope);
    const chunks = [];
    for await (const chunk of downloaded.body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('test receipt');
    await expect(storage.readProofFile(saved.uri, saved.metadata, { ...scope, organizationId: 'org-b' })).rejects.toThrow('does not belong');
    await expect(storage.readProofFile(saved.uri, saved.metadata, { ...scope, routeRunStopId: 'stop-b' })).rejects.toThrow('does not belong');
  });

  it('reserves a unique object without writing bytes and writes only matching content to that object', async () => {
    const storage = new ProofStorageService();
    const input = { ...scope, type: 'DOCUMENT' as const, originalName: 'receipt.pdf',
      mimeType: 'application/pdf', buffer: Buffer.from('test receipt') };
    const planned = storage.planProofFile(input);
    expect(await readdir(root)).toEqual([]);
    await expect(storage.saveProofFile({ ...input, buffer: Buffer.from('other receipt') }, planned))
      .rejects.toThrow('does not match its reserved object');
    expect(await readdir(root)).toEqual([]);
    expect(await storage.saveProofFile(input, planned)).toEqual(planned);
    const downloaded = await storage.readProofFile(planned.uri, planned.metadata, scope);
    const chunks: Buffer[] = [];
    for await (const chunk of downloaded.body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('test receipt');
  });

  it('checks only the owned local object and distinguishes absence without reading its bytes', async () => {
    const storage = new ProofStorageService();
    const input = { ...scope, type: 'DOCUMENT' as const, originalName: 'receipt.pdf', buffer: Buffer.from('test receipt') };
    const planned = storage.planProofFile(input);
    expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
    await storage.saveProofFile(input, planned);
    expect(await storage.checkProofObjectPresence(planned, scope)).toBe('present');
    await expect(storage.checkProofObjectPresence(planned, { ...scope, organizationId: 'other-org' }))
      .rejects.toThrow('does not belong');
    await expect(storage.checkProofObjectPresence({ ...planned, uri: 'local-proof://other-key' }, scope))
      .rejects.toThrow('do not match');
  });

  it('deletes only a newly stored local proof with matching owner and key', async () => {
    const storage = new ProofStorageService();
    const saved = await storage.saveProofFile({ ...scope, type: 'DOCUMENT', originalName: 'receipt.pdf', buffer: Buffer.from('test receipt') });
    await expect(storage.deleteProofFile(saved, { ...scope, routeRunStopId: 'other-stop' }))
      .rejects.toThrow('does not belong');
    const before = await storage.readProofFile(saved.uri, saved.metadata, scope);
    const chunks: Buffer[] = [];
    for await (const chunk of before.body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('test receipt');
    await storage.deleteProofFile(saved, scope);
    await expect(storage.readProofFile(saved.uri, saved.metadata, scope)).rejects.toThrow('not available');
  });

  it('keeps explicit local writes and legacy local reads separate from R2 mode', async () => {
    vi.stubEnv('R2_ENDPOINT', 'https://storage.example.test');
    vi.stubEnv('R2_BUCKET', 'proofs');
    vi.stubEnv('R2_ACCESS_KEY_ID', 'test-key');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'test-secret');
    const storage = new ProofStorageService();
    const saved = await storage.saveProofFile({
      ...scope,
      type: 'DOCUMENT',
      originalName: 'receipt.pdf',
      buffer: Buffer.from('test receipt'),
    });
    expect(saved.metadata.storageProvider).toBe('local');
    vi.stubEnv('STORAGE_MODE', 'r2');
    const downloaded = await storage.readProofFile(saved.uri, saved.metadata, scope);
    const chunks = [];
    for await (const chunk of downloaded.body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('test receipt');
  });

  it.each(['../secret', 'org-a/stop-a/../../../secret', 'org-a/stop-a/%2e%2e%2fsecret', 'org-a/stop-a/file.pdf', 'org-a/stop-a/a\\b'])('rejects malformed key %s before reading', async (key) => {
    await expect(new ProofStorageService().readProofFile(`local-proof://${key}`, {}, scope)).rejects.toThrow('does not belong');
  });

  it('rejects missing ownership on upload', async () => {
    await expect(new ProofStorageService().saveProofFile({ routeRunStopId: 'stop-a', type: 'BOL', originalName: 'x', buffer: Buffer.from('x') })).rejects.toThrow('ownership');
  });

  it.each(['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'])
    ('never writes a local proof when R2 mode lacks %s', async (name) => {
      vi.stubEnv('STORAGE_MODE', 'r2');
      vi.stubEnv('R2_ENDPOINT', 'https://storage.example.test');
      vi.stubEnv('R2_BUCKET', 'proofs');
      vi.stubEnv('R2_ACCESS_KEY_ID', 'test-key');
      vi.stubEnv('R2_SECRET_ACCESS_KEY', 'test-secret');
      vi.stubEnv(name, '');
      const fetchMock = vi.spyOn(globalThis, 'fetch');
      try {
        await expect(new ProofStorageService().saveProofFile({
          ...scope,
          type: 'DOCUMENT',
          originalName: 'receipt.pdf',
          buffer: Buffer.from('test receipt'),
        })).rejects.toThrow('Proof storage is not configured');
        expect(await readdir(root)).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }
    });

  it('rejects an upload when storage mode is unset instead of inferring local storage', async () => {
    vi.stubEnv('STORAGE_MODE', '');
    await expect(new ProofStorageService().saveProofFile({
      ...scope,
      type: 'DOCUMENT',
      originalName: 'receipt.pdf',
      buffer: Buffer.from('test receipt'),
    })).rejects.toThrow('Proof storage is not configured');
    expect(await readdir(root)).toEqual([]);
  });

  it('rejects alternate R2 buckets and foreign keys without a network request', async () => {
    vi.stubEnv('R2_ENDPOINT', 'https://storage.example.test');
    vi.stubEnv('R2_BUCKET', 'proofs');
    vi.stubEnv('R2_ACCESS_KEY_ID', 'test-key');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'test-secret');
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    try {
      const storage = new ProofStorageService();
      await expect(storage.readProofFile('r2://foreign/anything', {}, scope)).rejects.toThrow('bucket');
      await expect(storage.readProofFile('r2://proofs/org-b/stop-a/123-12345678-1234-1234-1234-123456789abc-x.pdf', {}, scope)).rejects.toThrow('does not belong');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });
});
