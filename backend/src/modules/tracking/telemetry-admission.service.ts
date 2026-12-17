import { createHash } from 'node:crypto';
import { HttpException, HttpStatus, Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';

const TOKEN_CAPACITY = 4;
const TOKEN_REFILL_MS = 5000;
const TOKEN_TTL_MS = 120000;
const MAX_LOCAL_IDENTITIES = 10000;

type AdmissionOptions = {
  redisUrl?: string;
  redisHost?: string;
  redisPort?: number;
  redisPassword?: string;
  production?: boolean;
};

type LocalBucket = { tokens: number; updatedAt: number };

// Redis TIME and a Lua script make the rate decision atomic across replicas.
// A bucket allows four immediate fixes, then replenishes one every five seconds.
const ADMIT_SCRIPT = `
local current = redis.call('TIME')
local now = current[1] * 1000 + math.floor(current[2] / 1000)
local values = redis.call('HMGET', KEYS[1], 'tokens', 'updatedAt')
local tokens = tonumber(values[1]) or tonumber(ARGV[1])
local updatedAt = tonumber(values[2]) or now
tokens = math.min(tonumber(ARGV[1]), tokens + math.max(0, now - updatedAt) / tonumber(ARGV[2]))
if tokens < 1 then
  return {0, math.ceil((1 - tokens) * tonumber(ARGV[2]))}
end
redis.call('HSET', KEYS[1], 'tokens', tokens - 1, 'updatedAt', now)
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return {1, 0}
`;

export class TelemetryRateLimitError extends HttpException {
  constructor(readonly retryAfterMs: number) {
    super({
      code: 'RATE_LIMITED',
      message: 'Location update rate limit exceeded',
      retryAfterMs,
    }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export class TelemetryAdmissionUnavailableError extends ServiceUnavailableException {
  constructor() {
    super({
      code: 'ADMISSION_UNAVAILABLE',
      message: 'Location updates temporarily unavailable',
    });
  }
}

@Injectable()
export class TelemetryAdmissionService implements OnModuleDestroy {
  private readonly options: AdmissionOptions;
  private readonly localBuckets = new Map<string, LocalBucket>();
  private redis?: Redis;
  private connecting?: Promise<void>;

  constructor(options: AdmissionOptions = {
    redisUrl: process.env.REDIS_URL,
    redisHost: process.env.REDIS_HOST,
    redisPort: Number(process.env.REDIS_PORT || 6379),
    redisPassword: process.env.REDIS_PASSWORD,
    production: process.env.NODE_ENV === 'production',
  }) {
    this.options = options;
  }

  private key(organizationId: string, actorId: string) {
    const digest = createHash('sha256').update(`${organizationId}\0${actorId}`).digest('hex');
    return `trovan:telemetry:admission:${digest}`;
  }

  private async redisClient(): Promise<Redis> {
    if (!this.redis || this.redis.status === 'end') {
      this.redis = this.options.redisUrl
        ? new Redis(this.options.redisUrl, {
          lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
          connectTimeout: 1000, commandTimeout: 1000, retryStrategy: () => null,
        })
        : new Redis({
          host: this.options.redisHost,
          port: this.options.redisPort || 6379,
          password: this.options.redisPassword || undefined,
          lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
          connectTimeout: 1000, commandTimeout: 1000, retryStrategy: () => null,
        });
      this.redis.on('error', () => undefined);
    }
    const client = this.redis;
    if (client.status !== 'ready') {
      if (!this.connecting) {
        this.connecting = client.connect().then(() => undefined).finally(() => {
          this.connecting = undefined;
        });
      }
      await this.connecting;
    }
    if (client.status !== 'ready') throw new Error('Redis is not ready');
    return client;
  }

  private admitLocally(key: string) {
    const now = Date.now();
    const existing = this.localBuckets.get(key);
    if (!existing && this.localBuckets.size >= MAX_LOCAL_IDENTITIES) {
      for (const [candidate, bucket] of this.localBuckets) {
        if (now - bucket.updatedAt >= TOKEN_TTL_MS) this.localBuckets.delete(candidate);
      }
      if (this.localBuckets.size >= MAX_LOCAL_IDENTITIES) {
        throw new TelemetryAdmissionUnavailableError();
      }
    }
    const tokens = existing
      ? Math.min(TOKEN_CAPACITY, existing.tokens + Math.max(0, now - existing.updatedAt) / TOKEN_REFILL_MS)
      : TOKEN_CAPACITY;
    if (tokens < 1) throw new TelemetryRateLimitError(Math.ceil((1 - tokens) * TOKEN_REFILL_MS));
    this.localBuckets.set(key, { tokens: tokens - 1, updatedAt: now });
  }

  async admit(organizationId: string, actorId: string) {
    if (!organizationId || !actorId) {
      throw new TelemetryAdmissionUnavailableError();
    }
    const key = this.key(organizationId, actorId);
    if (!this.options.redisUrl && !this.options.redisHost) {
      // Local preview may run without Redis. Paid-pilot production fails closed;
      // the readiness gate also requires Redis and a running worker.
      if (this.options.production) throw new TelemetryAdmissionUnavailableError();
      this.admitLocally(key);
      return;
    }
    try {
      const client = await this.redisClient();
      const result = await client.eval(
        ADMIT_SCRIPT, 1, key, TOKEN_CAPACITY, TOKEN_REFILL_MS, TOKEN_TTL_MS,
      ) as [number, number];
      if (!Array.isArray(result) || result.length !== 2) throw new Error('Invalid admission result');
      if (Number(result[0]) === 0) throw new TelemetryRateLimitError(Number(result[1]));
      if (Number(result[0]) !== 1) throw new Error('Invalid admission decision');
    } catch (error) {
      if (error instanceof TelemetryRateLimitError) throw error;
      throw new TelemetryAdmissionUnavailableError();
    }
  }

  onModuleDestroy() {
    this.redis?.disconnect();
    this.localBuckets.clear();
  }
}
