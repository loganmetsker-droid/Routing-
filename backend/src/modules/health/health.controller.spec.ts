import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  DiskHealthIndicator,
  HealthCheckService,
  MemoryHealthIndicator,
  TypeOrmHealthIndicator,
} from '@nestjs/terminus';
import request from 'supertest';
import { isBackendReady, readBackendReleaseSha } from '../../../../scripts/backend-health-contract.mjs';
import { ApiResponseInterceptor } from '../../common/api/api-response.interceptor';
import { WorkosService } from '../../common/integrations/workos.service';
import { RuntimeStatusService } from '../../common/runtime/runtime-status.service';
import { ProofStorageService } from '../dispatch/services/proof-storage.service';
import { JobsService } from '../jobs/jobs.service';
import { HealthController } from './health.controller';

function runtimeSummary(overrides: Record<string, unknown> = {}) {
  return {
    startedAt: new Date().toISOString(),
    release: { sha: 'a'.repeat(40) },
    envSource: 'test',
    nodeEnv: 'production',
    authMode: 'workos',
    queue: { mode: 'redis', required: true },
    worker: {
      mode: 'embedded',
      state: 'idle',
      registeredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      lastRunStartedAt: null,
      lastRunCompletedAt: null,
      lastRunDurationMs: null,
      lastFailure: null,
    },
    optimization: { mode: 'service' },
    storage: { mode: 'r2', configured: true },
    database: {
      source: 'DATABASE_URL',
      host: 'db',
      port: 5432,
      database: 'trovan',
    },
    integrations: {
      workos: { configured: true },
      stripe: { configured: true },
      postmark: { configured: true },
      leadIntake: {
        persistenceConfigured: true,
        operatorNotificationConfigured: true,
      },
      twilio: { configured: false },
      storage: { configured: true, mode: 'r2' },
    },
    ...overrides,
  };
}

function createController(summary = runtimeSummary()) {
  const config = new Map<string, string>([
    ['NODE_ENV', 'production'],
    ['QUEUE_REQUIRED', 'true'],
    ['REDIS_URL', 'redis://redis:6379'],
    ['ROUTING_SERVICE_URL', 'https://routing.example.test'],
  ]);
  return new HealthController(
    {} as never,
    { pingCheck: vi.fn().mockResolvedValue({ database: { status: 'up' } }) } as never,
    {} as never,
    {} as never,
    { get: (key: string, fallback?: string) => config.get(key) ?? fallback } as ConfigService,
    { getSummary: () => summary } as never,
    {
      getQueueStatus: vi.fn().mockResolvedValue({
        queueEnabled: true,
        waiting: [],
        counts: {
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
        },
      }),
    } as never,
    { getOverview: vi.fn().mockResolvedValue({ controls: { emailReady: true } }) } as never,
    { getOverview: vi.fn().mockResolvedValue({ controls: {} }) } as never,
    { checkAvailability: vi.fn().mockResolvedValue(true) } as never,
    { checkR2Availability: vi.fn().mockResolvedValue(true) } as never,
  );
}

describe('HealthController readiness', () => {
  it.each([false, true])('never queries or exposes tenant diagnostics when failing=%s', async (failing) => {
    const summary = runtimeSummary();
    if (failing) summary.worker.heartbeatAt = null;
    const controller = createController(summary);
    const notifications = (controller as any).notificationsService.getOverview;
    const platform = (controller as any).platformService.getOverview;
    notifications.mockResolvedValue({ recipient: 'private@example.test', message: 'private', trackingUrl: 'secret', organizationId: 'foreign' });
    const response = { status: vi.fn() };
    const result = await controller.readiness(response as never);
    expect(response.status).toHaveBeenCalledWith(failing ? 503 : 200);
    expect(notifications).not.toHaveBeenCalled();
    expect(platform).not.toHaveBeenCalled();
    expect(Object.keys(result).sort()).toEqual(['dependencies', 'launchWarnings', 'missingCritical', 'status']);
    for (const dependency of Object.values(result.dependencies)) {
      expect(Object.keys(dependency).sort()).toEqual(['configured', 'required', 'status']);
    }
  });
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ matrixMode: 'road_network' }) }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns 200 when every assisted-pilot dependency is ready', async () => {
    const response = { status: vi.fn() };
    const result = await createController().readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(200);
    expect(result.status).toBe('ok');
    expect(result.missingCritical).toEqual([]);
    expect(fetch).toHaveBeenCalledWith('https://routing.example.test/health/readiness', expect.any(Object));
  });

  it('returns 503 when the active road-matrix probe is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) =>
      url.endsWith('/health/readiness')
        ? { ok: false, status: 503 }
        : { ok: true, status: 200 }));
    const response = { status: vi.fn() };
    const result = await createController().readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toContain('routingService');
  });

  it.each(['estimated', undefined])('returns 503 when hosted routing health reports matrix mode %s', async (matrixMode) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ matrixMode }),
    }));
    const response = { status: vi.fn() };
    const result = await createController().readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toContain('routingService');
    expect(result.dependencies.routingService.status).toBe('down');
  });

  it('returns 503 when hosted routing health has an unreadable body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => { throw new SyntaxError('invalid JSON'); },
    }));
    const response = { status: vi.fn() };
    const result = await createController().readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toContain('routingService');
  });

  it('returns 503 when the hosted worker has no current heartbeat', async () => {
    const summary = runtimeSummary({
      worker: {
        ...runtimeSummary().worker,
        heartbeatAt: null,
      },
    });
    const response = { status: vi.fn() };
    const result = await createController(summary).readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.status).toBe('error');
    expect(result.missingCritical).toContain('worker');
  });

  it('returns 503 promptly when Redis never answers the queue probe', async () => {
    vi.useFakeTimers();
    try {
      const controller = createController();
      (controller as any).jobsService.getQueueStatus.mockReturnValue(
        new Promise(() => undefined),
      );
      const response = { status: vi.fn() };
      const readiness = controller.readiness(response as never);

      await vi.advanceTimersByTimeAsync(3_001);
      const result = await readiness;

      expect(response.status).toHaveBeenCalledWith(503);
      expect(result.missingCritical).toContain('redis');
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns 503 when a configured hosted provider is unavailable', async () => {
    const controller = createController();
    (controller as any).workosService.checkAvailability.mockResolvedValue(false);
    const response = { status: vi.fn() };
    const result = await controller.readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toContain('workos');
    expect(result.dependencies.workos.status).toBe('down');
  });

  it('returns 503 when the configured Postmark service probe fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) =>
      url.includes('api.postmarkapp.com')
        ? { ok: false, status: 503 }
        : { ok: true, status: 200, json: async () => ({ matrixMode: 'road_network' }) }));
    const response = { status: vi.fn() };
    const result = await createController().readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toContain('postmark');
    expect(result.dependencies.postmark.status).toBe('down');
  });

  it('returns 503 when configured R2 object storage is unavailable', async () => {
    const controller = createController();
    (controller as any).proofStorageService.checkR2Availability.mockResolvedValue(false);
    const response = { status: vi.fn() };
    const result = await controller.readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toContain('storage');
    expect(result.dependencies.storage.status).toBe('down');
  });

  it('bounds the whole readiness request even if the database, response bodies and provider clients do not settle', async () => {
    vi.useFakeTimers();
    try {
      const controller = createController();
      const never = new Promise<never>(() => undefined);
      (controller as any).db.pingCheck.mockReturnValue(never);
      (controller as any).workosService.checkAvailability.mockReturnValue(never);
      (controller as any).proofStorageService.checkR2Availability.mockReturnValue(never);
      const body = vi.fn(() => never);
      const requests = vi.fn((url: string, _options: RequestInit) =>
        url.includes('api.postmarkapp.com') ? never : Promise.resolve({ ok: true, json: body }));
      vi.stubGlobal('fetch', requests);
      const responses = Array.from({ length: 8 }, () => ({ status: vi.fn() }));
      const checks = responses.map(response => controller.readiness(response as never));

      await vi.advanceTimersByTimeAsync(4_001);
      expect(responses.every(response => response.status.mock.calls[0]?.[0] === 503)).toBe(true);
      expect(requests).toHaveBeenCalledTimes(2);
      expect(requests.mock.calls.every(([, options]) => options.signal?.aborted)).toBe(true);
      expect(body).toHaveBeenCalledTimes(1);
      expect((controller as any).db.pingCheck).toHaveBeenCalledTimes(1);
      expect((controller as any).workosService.checkAvailability).toHaveBeenCalledTimes(1);
      expect((controller as any).proofStorageService.checkR2Availability).toHaveBeenCalledTimes(1);
      for (const result of await Promise.all(checks)) {
        expect([...result.missingCritical].sort()).toEqual(['database', 'postmark', 'routingService', 'storage', 'workos']);
        expect(result.dependencies.redis.status).toBe('up');
        expect(result.dependencies.worker.status).toBe('up');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a scoped 503 instead of throwing if a dependency rejects synchronously', async () => {
    const controller = createController();
    (controller as any).db.pingCheck.mockImplementation(() => { throw new Error('internal database error'); });
    const response = { status: vi.fn() };
    const result = await controller.readiness(response as never);
    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toEqual(['database']);
    expect(JSON.stringify(result)).not.toContain('internal database error');
  });

  it('shares concurrent readiness probes and rechecks after a bounded cache window', async () => {
    const controller = createController();
    const ping = (controller as any).db.pingCheck;
    const queue = (controller as any).jobsService.getQueueStatus;
    const workos = (controller as any).workosService.checkAvailability;
    const storage = (controller as any).proofStorageService.checkR2Availability;
    const clock = vi.spyOn(Date, 'now');
    const startedAt = Date.now();
    let now = startedAt;
    clock.mockImplementation(() => now);
    let releasePing!: () => void;
    const pendingPing = new Promise<void>((resolve) => { releasePing = resolve; });
    ping.mockImplementationOnce(() => pendingPing);

    try {
      const responses = Array.from({ length: 12 }, () => ({ status: vi.fn() }));
      const pending = responses.map((response) => controller.readiness(response as never));
      await Promise.resolve();
      expect(ping).toHaveBeenCalledTimes(1);
      expect(queue).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(2); // routing and Postmark
      expect(workos).toHaveBeenCalledTimes(1);

      releasePing();
      const results = await Promise.all(pending);
      expect(storage).toHaveBeenCalledTimes(1);
      expect(results.every((result) => result.status === 'ok')).toBe(true);
      expect(responses.every((response) => response.status.mock.calls[0]?.[0] === 200)).toBe(true);

      await controller.readiness({ status: vi.fn() } as never);
      expect(ping).toHaveBeenCalledTimes(1);

      now += 2_100;
      ping.mockRejectedValueOnce(new Error('database unavailable'));
      const failedResponse = { status: vi.fn() };
      const failed = await controller.readiness(failedResponse as never);
      expect(ping).toHaveBeenCalledTimes(2);
      expect(failedResponse.status).toHaveBeenCalledWith(503);
      expect(failed.missingCritical).toContain('database');
    } finally {
      releasePing();
      clock.mockRestore();
    }
  });
});

describe('HealthController runtime', () => {
  it('returns public queue and worker status with release identity when Redis answers', async () => {
    const controller = createController();
    const result = await controller.runtime();

    expect(result.status).toBe('ok');
    expect(result).toEqual({
      status: 'ok',
      runtime: { release: { sha: 'a'.repeat(40) } },
      queue: { status: 'ok' },
      worker: { status: 'ok' },
    });
  });

  it('does not disclose internal runtime topology or raw worker failures', async () => {
    const sensitive = 'postgres.internal.private:5432 secret failure';
    const controller = createController(runtimeSummary({
      envSource: '/private/runtime/.env',
      database: { source: 'DATABASE_URL', host: 'postgres.internal.private', port: 5432, database: 'customer_data' },
      worker: { ...runtimeSummary().worker, lastFailure: sensitive },
    }));

    const result = await controller.runtime();
    const body = JSON.stringify(result);
    expect(body).not.toContain('postgres.internal.private');
    expect(body).not.toContain('/private/runtime/.env');
    expect(body).not.toContain('customer_data');
    expect(body).not.toContain('secret failure');
    expect(body).not.toContain('workos');
    expect(body).not.toContain('stripe');
    expect(body).not.toContain('postmark');
    expect(body).not.toContain('waiting');
  });

  it('returns an unavailable queue state when Redis never answers', async () => {
    vi.useFakeTimers();
    try {
      const controller = createController();
      (controller as any).jobsService.getQueueStatus.mockReturnValue(
        new Promise(() => undefined),
      );
      const runtime = controller.runtime();

      await vi.advanceTimersByTimeAsync(3_001);
      const result = await runtime;

      expect(result.status).toBe('error');
      expect(result.queue.status).toBe('unavailable');
      expect(Object.keys(result.queue)).toEqual(['status']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('HealthController HTTP route contract', () => {
  it.each([true, false])('uses the production wire envelope for runtime and readiness (ready=%s)', async (ready) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ matrixMode: 'road_network' }) }),
    );
    const summary = runtimeSummary();
    if (!ready) summary.worker.heartbeatAt = null;
    const controller = createController(summary);
    const module = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: HealthCheckService, useValue: (controller as any).health },
        { provide: TypeOrmHealthIndicator, useValue: (controller as any).db },
        { provide: MemoryHealthIndicator, useValue: (controller as any).memory },
        { provide: DiskHealthIndicator, useValue: (controller as any).disk },
        { provide: ConfigService, useValue: (controller as any).configService },
        { provide: RuntimeStatusService, useValue: (controller as any).runtimeStatusService },
        { provide: JobsService, useValue: (controller as any).jobsService },
        { provide: WorkosService, useValue: (controller as any).workosService },
        { provide: ProofStorageService, useValue: (controller as any).proofStorageService },
      ],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api', { exclude: ['health', 'graphql'] });
    app.useGlobalInterceptors(new ApiResponseInterceptor());
    try {
      await app.init();
      const readiness = await request(app.getHttpServer()).get('/api/health/readiness').expect(ready ? 200 : 503);
      expect(readiness.body).toMatchObject({ data: { status: ready ? 'ok' : 'error' }, error: null });
      expect(readiness.body.status).toBeUndefined();
      expect(isBackendReady(readiness.body)).toBe(ready);
      const runtime = await request(app.getHttpServer()).get('/api/health/runtime').expect(200);
      expect(runtime.body).toMatchObject({ data: { runtime: { release: { sha: 'a'.repeat(40) } } }, error: null });
      expect(runtime.body.runtime).toBeUndefined();
      expect(readBackendReleaseSha(runtime.body)).toBe('a'.repeat(40));
      await request(app.getHttpServer()).get('/health/readiness').expect(404);
    } finally {
      await app.close();
      vi.unstubAllGlobals();
    }
  });
});
