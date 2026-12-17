import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'crypto';
import { createReadStream, type ReadStream } from 'fs';
import { mkdir, stat, unlink, writeFile } from 'fs/promises';
import { isAbsolute, join, relative, resolve } from 'path';
import { PROOF_UPLOAD_OPTIONS } from '../../../common/files/proof-upload-options';
import {
  getMissingProofStorageConfig,
  getProofStorageMode,
  getR2ProofStorageConfig,
  type R2ProofStorageConfig,
} from '../../../common/runtime/proof-storage-config.util';

export const R2_PROOF_REQUEST_TIMEOUT_MS = 30_000;
const MAX_PROOF_BYTES = PROOF_UPLOAD_OPTIONS.limits.fileSize;

export type ProofFileInput = {
  organizationId?: string | null;
  routeRunStopId: string;
  type: 'BOL' | 'DOCUMENT';
  originalName: string;
  mimeType?: string | null;
  buffer: Buffer;
};

export type StoredProofFile = {
  uri: string;
  metadata: {
    storageProvider: 'local' | 'r2';
    storageKey: string;
    storageBucket?: string;
    originalName: string;
    mimeType: string;
    size: number;
    checksumSha256: string;
  };
};

export type ProofObjectReference = {
  uri: string;
  metadata: Pick<StoredProofFile['metadata'], 'storageProvider' | 'storageKey' | 'storageBucket'>;
};

export type ProofFileDownload = {
  body: Buffer | ReadStream;
  contentType: string;
  filename: string;
  size?: number;
};

@Injectable()
export class ProofStorageService {
  private get localRoot() {
    return resolve(
      process.env.PROOF_STORAGE_DIR ||
        process.env.LOCAL_STORAGE_DIR ||
        join(process.cwd(), '.local-storage', 'proof-artifacts'),
    );
  }

  private get r2Config() {
    return getR2ProofStorageConfig();
  }

  planProofFile(input: ProofFileInput): StoredProofFile {
    this.validateScope(input);
    if (!input.buffer?.length) {
      throw new BadRequestException('Proof upload file is empty');
    }
    if (input.buffer.length > MAX_PROOF_BYTES) {
      throw new BadRequestException('Proof file exceeds the 15 MiB limit');
    }

    const originalName = sanitizeFilename(input.originalName || 'proof-file');
    const mimeType = input.mimeType || 'application/octet-stream';
    const checksumSha256 = sha256(input.buffer);
    const storageKey = [
      input.organizationId || 'unscoped',
      input.routeRunStopId,
      `${Date.now()}-${randomUUID()}-${originalName}`,
    ].join('/');

    if (getMissingProofStorageConfig().length > 0) {
      throw new ServiceUnavailableException('Proof storage is not configured. Please retry.');
    }
    if (getProofStorageMode() === 'r2') {
      const r2Config = this.r2Config;
      if (!r2Config) {
        throw new ServiceUnavailableException('Proof storage is not configured. Please retry.');
      }
      return {
        uri: `r2://${r2Config.bucket}/${storageKey}`,
        metadata: {
          storageProvider: 'r2',
          storageBucket: r2Config.bucket,
          storageKey,
          originalName,
          mimeType,
          size: input.buffer.length,
          checksumSha256,
        },
      };
    }
    return {
      uri: `local-proof://${storageKey}`,
      metadata: {
        storageProvider: 'local',
        storageKey,
        originalName,
        mimeType,
        size: input.buffer.length,
        checksumSha256,
      },
    };
  }

  async saveProofFile(input: ProofFileInput, planned?: StoredProofFile): Promise<StoredProofFile> {
    const target = planned || this.planProofFile(input);
    if (planned) {
      this.validateScope(input);
      this.validateOwnedKey(target.metadata.storageKey, input);
      if (!input.buffer?.length || input.buffer.length > MAX_PROOF_BYTES ||
        target.metadata.size !== input.buffer.length ||
        target.metadata.checksumSha256 !== sha256(input.buffer) ||
        target.metadata.originalName !== sanitizeFilename(input.originalName || 'proof-file') ||
        target.metadata.mimeType !== (input.mimeType || 'application/octet-stream')) {
        throw new BadRequestException('Proof upload does not match its reserved object');
      }
    }
    if (getMissingProofStorageConfig().length > 0 || target.metadata.storageProvider !== getProofStorageMode()) {
      throw new ServiceUnavailableException('Proof storage configuration changed after reservation');
    }
    const storageKey = target.metadata.storageKey;
    if (target.metadata.storageProvider === 'r2') {
      const config = this.r2Config;
      if (!config || target.metadata.storageBucket !== config.bucket ||
        target.uri !== `r2://${config.bucket}/${storageKey}`) {
        throw new ServiceUnavailableException('R2 proof storage configuration changed after reservation');
      }
      await this.putR2Object(config, storageKey, input.buffer, target.metadata.mimeType);
      return target;
    }
    if (target.uri !== `local-proof://${storageKey}`) {
      throw new BadRequestException('Proof storage key and URI do not match');
    }
    const filePath = this.localPathForKey(storageKey);
    await mkdir(resolve(filePath, '..'), { recursive: true });
    await writeFile(filePath, input.buffer);
    return target;
  }

  async readProofFile(
    uri: string,
    metadata: Record<string, unknown>,
    scope: { organizationId?: string | null; routeRunStopId: string },
  ): Promise<ProofFileDownload> {
    this.validateScope(scope);
    const filename =
      typeof metadata.originalName === 'string'
        ? sanitizeFilename(metadata.originalName)
        : 'proof-file';
    const contentType =
      typeof metadata.mimeType === 'string'
        ? metadata.mimeType
        : 'application/octet-stream';

    if (uri.startsWith('local-proof://')) {
      const storageKey = uri.replace(/^local-proof:\/\//, '');
      this.validateOwnedKey(storageKey, scope);
      const filePath = this.localPathForKey(storageKey);
      const info = await stat(filePath).catch(() => null);
      if (!info) {
        throw new BadRequestException('Proof file is not available on local storage');
      }
      return {
        body: createReadStream(filePath),
        contentType,
        filename,
        size: info.size,
      };
    }

    if (uri.startsWith('r2://')) {
      const r2Config = this.r2Config;
      if (!r2Config) {
        throw new BadRequestException('R2 proof storage is not configured');
      }
      const prefix = `r2://${r2Config.bucket}/`;
      if (!uri.startsWith(prefix)) throw new BadRequestException('Invalid proof storage bucket');
      const storageKey = uri.slice(prefix.length);
      this.validateOwnedKey(storageKey, scope);
      const body = await this.getR2Object(r2Config, storageKey);
      return {
        body,
        contentType,
        filename,
        size: body.length,
      };
    }

    throw new BadRequestException('Proof artifact does not reference a stored file');
  }

  /** Read-only exact-key check for operator reconciliation; provider failures are never absence. */
  async checkProofObjectPresence(
    stored: ProofObjectReference,
    scope: { organizationId?: string | null; routeRunStopId: string },
  ): Promise<'present' | 'absent'> {
    this.validateScope(scope);
    const storageKey = stored?.metadata?.storageKey;
    if (typeof storageKey !== 'string') throw new BadRequestException('Proof storage key is required');
    this.validateOwnedKey(storageKey, scope);
    if (stored.metadata.storageProvider !== getProofStorageMode() || getMissingProofStorageConfig().length > 0) {
      throw new ServiceUnavailableException('Proof storage configuration changed after reservation');
    }
    if (stored.metadata.storageProvider === 'local') {
      if (stored.uri !== `local-proof://${storageKey}`) {
        throw new BadRequestException('Proof storage key and URI do not match');
      }
      try {
        const info = await stat(this.localPathForKey(storageKey));
        if (!info.isFile()) throw new ServiceUnavailableException('Local proof presence could not be confirmed');
        return 'present';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
        throw new ServiceUnavailableException('Local proof presence could not be confirmed');
      }
    }
    if (stored.metadata.storageProvider === 'r2') {
      const config = this.r2Config;
      if (!config || stored.metadata.storageBucket !== config.bucket ||
        stored.uri !== `r2://${config.bucket}/${storageKey}`) {
        throw new BadRequestException('Proof storage bucket, key, or URI does not match');
      }
      const url = buildR2Url(config.endpoint, config.bucket, storageKey);
      const headers = this.signR2Request(config, 'HEAD', url, sha256(Buffer.alloc(0)));
      return this.withR2Response(url, { method: 'HEAD', headers }, response => {
        if (response.status === 200) return 'present';
        if (response.status === 404) return 'absent';
        throw new ServiceUnavailableException('R2 proof presence could not be confirmed');
      }, 3_000);
    }
    throw new BadRequestException('Unsupported proof storage provider');
  }

  /** Only use after confirming that this request's unique object has no database reference. */
  async deleteProofFile(
    stored: ProofObjectReference,
    scope: { organizationId?: string | null; routeRunStopId: string },
  ): Promise<void> {
    this.validateScope(scope);
    const storageKey = stored?.metadata?.storageKey;
    if (typeof storageKey !== 'string') throw new BadRequestException('Proof storage key is required');
    this.validateOwnedKey(storageKey, scope);

    if (stored.metadata.storageProvider === 'local') {
      if (stored.uri !== `local-proof://${storageKey}`) {
        throw new BadRequestException('Proof storage key and URI do not match');
      }
      try {
        await unlink(this.localPathForKey(storageKey));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new ServiceUnavailableException('Local proof cleanup could not be confirmed');
        }
      }
      return;
    }

    if (stored.metadata.storageProvider === 'r2') {
      const config = this.r2Config;
      if (!config) throw new ServiceUnavailableException('R2 proof storage is not configured');
      if (stored.metadata.storageBucket !== config.bucket ||
        !stored.uri.startsWith(`r2://${config.bucket}/`)) {
        throw new BadRequestException('Invalid proof storage bucket');
      }
      if (stored.uri !== `r2://${config.bucket}/${storageKey}`) {
        throw new BadRequestException('Proof storage key and URI do not match');
      }
      const url = buildR2Url(config.endpoint, config.bucket, storageKey);
      const headers = this.signR2Request(config, 'DELETE', url, sha256(Buffer.alloc(0)));
      await this.withR2Response(url, { method: 'DELETE', headers }, response => {
        if (!response.ok) throw new BadRequestException(`R2 proof cleanup failed with ${response.status}`);
      });
      return;
    }

    throw new BadRequestException('Unsupported proof storage provider');
  }

  private validateScope(scope: { organizationId?: string | null; routeRunStopId: string }) {
    if (![scope?.organizationId, scope?.routeRunStopId].every((value) => typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value))) {
      throw new BadRequestException('Proof storage requires organization and stop ownership');
    }
  }

  private validateOwnedKey(key: string, scope: { organizationId?: string | null; routeRunStopId: string }) {
    const parts = key.split('/');
    if (parts.length !== 3 || parts[0] !== scope.organizationId || parts[1] !== scope.routeRunStopId ||
      !/^\d+-[0-9a-f-]{36}-[a-zA-Z0-9._-]+$/.test(parts[2])) {
      throw new BadRequestException('Proof file does not belong to this organization and stop');
    }
  }

  async checkR2Availability() {
    if (getProofStorageMode() !== 'r2' || getMissingProofStorageConfig().length > 0) return false;
    const config = this.r2Config;
    if (!config) return false;
    try {
      const endpoint = new URL(config.endpoint);
      const url = new URL(
        `/${encodeURIComponent(config.bucket)}?list-type=2&max-keys=1`,
        endpoint.origin,
      );
      const headers = this.signR2Request(config, 'GET', url, sha256(Buffer.alloc(0)));
      return await this.withR2Response(url, { method: 'GET', headers }, response => response.ok, 3_000);
    } catch {
      return false;
    }
  }

  private localPathForKey(storageKey: string) {
    const root = this.localRoot;
    const filePath = resolve(root, storageKey);
    const relativePath = relative(root, filePath);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
      throw new BadRequestException('Invalid proof storage key');
    }
    return filePath;
  }

  private async putR2Object(
    config: R2ProofStorageConfig,
    storageKey: string,
    body: Buffer,
    mimeType: string,
  ) {
    const url = buildR2Url(config.endpoint, config.bucket, storageKey);
    const payloadHash = sha256(body);
    const headers = this.signR2Request(config, 'PUT', url, payloadHash, {
      'content-type': mimeType,
    });
    await this.withR2Response(url, {
      method: 'PUT',
      headers,
      body,
    }, response => {
      if (!response.ok) {
        throw new BadRequestException(`R2 proof upload failed with ${response.status}`);
      }
    });
  }

  private async getR2Object(
    config: R2ProofStorageConfig,
    storageKey: string,
  ) {
    const url = buildR2Url(config.endpoint, config.bucket, storageKey);
    const payloadHash = sha256(Buffer.alloc(0));
    const headers = this.signR2Request(config, 'GET', url, payloadHash);
    return this.withR2Response(url, { method: 'GET', headers }, async response => {
      if (!response.ok) {
        throw new BadRequestException(`R2 proof download failed with ${response.status}`);
      }
      if (Number(response.headers.get('content-length')) > MAX_PROOF_BYTES) {
        throw new BadRequestException('Proof file exceeds the 15 MiB limit');
      }
      const reader = response.body?.getReader();
      if (!reader) return Buffer.alloc(0);
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          // Count actual decoded bytes even when Content-Length is absent or wrong.
          if (size > MAX_PROOF_BYTES) {
            throw new BadRequestException('Proof file exceeds the 15 MiB limit');
          }
          chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks, size);
      } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    });
  }

  private async withR2Response<T>(
    url: URL,
    init: RequestInit,
    consume: (response: Response) => T | Promise<T>,
    timeoutMs = R2_PROOF_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    let response: Response | undefined;
    try {
      response = await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
      // The deadline stays active during body consumption, not only until headers.
      return await consume(response);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException('R2 proof storage is temporarily unavailable. Please retry.');
    } finally {
      clearTimeout(timer);
      controller.abort();
      // Upload, readiness and failed downloads do not consume provider response bodies.
      // Cancel without awaiting an untrusted stream's cancellation implementation.
      if (response?.body && !response.body.locked) {
        void response.body.cancel().catch(() => undefined);
      }
    }
  }

  private signR2Request(
    config: R2ProofStorageConfig,
    method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
    url: URL,
    payloadHash: string,
    extraHeaders: Record<string, string> = {},
  ) {
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...extraHeaders,
    };
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames
      .map((name) => `${name}:${headers[name].trim()}\n`)
      .join('');
    const signedHeaders = signedHeaderNames.join(';');
    const canonicalRequest = [
      method,
      url.pathname,
      url.searchParams.toString(),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256(Buffer.from(canonicalRequest)),
    ].join('\n');
    const signature = hmac(
      hmac(
        hmac(
          hmac(Buffer.from(`AWS4${config.secretAccessKey}`), dateStamp),
          'auto',
        ),
        's3',
      ),
      'aws4_request',
    );
    const authorizationSignature = createHmac('sha256', signature)
      .update(stringToSign)
      .digest('hex');

    return {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${authorizationSignature}`,
    };
  }
}

function sanitizeFilename(value: string) {
  return (
    value
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 160) || 'proof-file'
  );
}

function sha256(value: Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: Buffer, value: string) {
  return createHmac('sha256', key).update(value).digest();
}

function buildR2Url(endpoint: string, bucket: string, storageKey: string) {
  const endpointUrl = new URL(endpoint);
  const encodedKey = storageKey
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return new URL(`/${encodeURIComponent(bucket)}/${encodedKey}`, endpointUrl.origin);
}
