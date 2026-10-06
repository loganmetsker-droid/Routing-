import { ConfigService } from '@nestjs/config';
import { HealthController } from './health.controller';

function runtimeSummary(overrides: Record<string, unknown> = {}) {
  return {
    startedAt: new Date().toISOString(),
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
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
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

  it('returns 503 when a configured hosted provider is unavailable', async () => {
    const controller = createController();
    (controller as any).workosService.checkAvailability.mockResolvedValue(false);
    const response = { status: vi.fn() };
    const result = await controller.readiness(response as never);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(result.missingCritical).toContain('workos');
    expect(result.dependencies.workos.status).toBe('down');
  });
});

describe('HealthController readiness response budget', () => {
  const delayed = <T>(value: T, ms = 2_750) =>
    new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const hanging = () => new Promise<never>(() => {});

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function observe(controller: HealthController) {
    const response = { status: vi.fn() };
    const observed: { settled: boolean; result?: any; error?: unknown } = { settled: false };
    const promise = controller.readiness(response as never).then(
      (result) => { observed.settled = true; observed.result = result; },
      (error) => { observed.settled = true; observed.error = error; },
    );
    return { response, observed, promise };
  }

  function slowHealthyProviders(controller: HealthController) {
    (controller as any).workosService.checkAvailability.mockImplementation(() => delayed(true));
    (controller as any).proofStorageService.checkR2Availability.mockImplementation(() => delayed(true));
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).includes('postmarkapp.com')
        ? delayed({ ok: true, status: 200 } as Response)
        : { ok: true, status: 200 } as Response,
    );
  }

  it('responds within the hosting deadline when three healthy providers each need 2750ms', async () => {
    const controller = createController();
    slowHealthyProviders(controller);
    const request = observe(controller);
    await vi.advanceTimersByTimeAsync(2_750);
    expect(request.observed.settled).toBe(true);
    expect(request.observed.error).toBeUndefined();
    expect(request.response.status).toHaveBeenCalledWith(200);
    expect(request.observed.result.missingCritical).toEqual([]);
  });

  it('reports all hung hosted providers down within three seconds', async () => {
    const controller = createController();
    (controller as any).workosService.checkAvailability.mockImplementation(hanging);
    (controller as any).proofStorageService.checkR2Availability.mockImplementation(hanging);
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).includes('postmarkapp.com') ? hanging() : { ok: true, status: 200 } as Response,
    );
    const request = observe(controller);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(request.observed.settled).toBe(true);
    expect(request.response.status).toHaveBeenCalledWith(503);
    expect(request.observed.result.missingCritical).toEqual(expect.arrayContaining(['workos', 'postmark', 'storage']));
  });

  it('keeps rejecting providers visible as readiness failures', async () => {
    const controller = createController();
    (controller as any).workosService.checkAvailability.mockRejectedValue(new Error('unavailable'));
    (controller as any).proofStorageService.checkR2Availability.mockRejectedValue(new Error('unavailable'));
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).includes('postmarkapp.com')) throw new Error('unavailable');
      return { ok: true, status: 200 } as Response;
    });
    const request = observe(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(request.observed.error).toBeUndefined();
    expect(request.response.status).toHaveBeenCalledWith(503);
    expect(request.observed.result.missingCritical).toEqual(expect.arrayContaining(['workos', 'postmark', 'storage']));
  });

  it.each(['database', 'redis'])('returns 503 for a hung %s within four seconds', async (dependency) => {
    const controller = createController();
    if (dependency === 'database') (controller as any).db.pingCheck.mockImplementation(hanging);
    else (controller as any).jobsService.getQueueStatus.mockImplementation(hanging);
    const request = observe(controller);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(request.observed.settled).toBe(true);
    expect(request.response.status).toHaveBeenCalledWith(503);
    expect(request.observed.result.missingCritical).toContain(dependency);
    expect(request.observed.result.dependencies[dependency].status).toBe('down');
  });

  it('bounds hung overview enrichment without changing healthy dependency statuses', async () => {
    const controller = createController();
    (controller as any).notificationsService.getOverview.mockImplementation(hanging);
    (controller as any).platformService.getOverview.mockImplementation(hanging);
    const request = observe(controller);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(request.observed.settled).toBe(true);
    expect(request.response.status).toHaveBeenCalledWith(200);
    expect(request.observed.result.missingCritical).toEqual([]);
    expect(request.observed.result.notifications).toBeNull();
    expect(request.observed.result.platform).toBeNull();
  });

  it('bounds routing requests even when the client does not settle after abort', async () => {
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).includes('routing.example.test') ? hanging() : { ok: true, status: 200 } as Response,
    );
    const request = observe(createController());
    await vi.advanceTimersByTimeAsync(4_000);
    expect(request.observed.settled).toBe(true);
    expect(request.response.status).toHaveBeenCalledWith(503);
    expect(request.observed.result.missingCritical).toContain('routingService');
  });

  it('shares one provider refresh across six concurrent requests and refreshes after cache expiry', async () => {
    const controller = createController();
    slowHealthyProviders(controller);
    const requests = Array.from({ length: 6 }, () => observe(controller));
    await vi.advanceTimersByTimeAsync(2_750);
    for (const request of requests) {
      expect(request.observed.settled).toBe(true);
      expect(request.response.status).toHaveBeenCalledWith(200);
    }
    expect((controller as any).workosService.checkAvailability).toHaveBeenCalledTimes(1);
    expect((controller as any).proofStorageService.checkR2Availability).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('postmarkapp.com'))).toHaveLength(1);
    const cached = observe(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(cached.response.status).toHaveBeenCalledWith(200);
    expect((controller as any).workosService.checkAvailability).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_001);
    (controller as any).workosService.checkAvailability.mockResolvedValue(false);
    const expired = observe(controller);
    await vi.advanceTimersByTimeAsync(2_750);
    expect(expired.response.status).toHaveBeenCalledWith(503);
    expect(expired.observed.result.missingCritical).toContain('workos');
    expect((controller as any).workosService.checkAvailability).toHaveBeenCalledTimes(2);
  });

  it('clears a failed in-flight refresh so a later probe can detect recovery', async () => {
    const controller = createController();
    (controller as any).workosService.checkAvailability.mockRejectedValue(new Error('unavailable'));
    const failed = observe(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(failed.response.status).toHaveBeenCalledWith(503);
    await vi.advanceTimersByTimeAsync(30_001);
    (controller as any).workosService.checkAvailability.mockResolvedValue(true);
    const recovered = observe(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(recovered.response.status).toHaveBeenCalledWith(200);
  });

  it('preserves missing-provider statuses and does not probe unconfigured providers', async () => {
    const summary = runtimeSummary();
    summary.integrations.workos.configured = false;
    summary.integrations.postmark.configured = false;
    summary.integrations.storage.configured = false;
    const controller = createController(summary);
    const request = observe(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(request.response.status).toHaveBeenCalledWith(503);
    for (const dependency of ['workos', 'postmark', 'storage']) {
      expect(request.observed.result.dependencies[dependency].status).toBe('missing');
    }
    expect((controller as any).workosService.checkAvailability).not.toHaveBeenCalled();
    expect((controller as any).proofStorageService.checkR2Availability).not.toHaveBeenCalled();
  });

  it('keeps local optional providers optional without starting hosted probes', async () => {
    const controller = createController();
    const configGet = (controller as any).configService.get;
    (controller as any).configService.get = (key: string, fallback?: string) =>
      key === 'NODE_ENV' ? 'test' : configGet(key, fallback);
    const request = observe(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(request.response.status).toHaveBeenCalledWith(200);
    expect((controller as any).workosService.checkAvailability).not.toHaveBeenCalled();
    expect((controller as any).proofStorageService.checkR2Availability).not.toHaveBeenCalled();
  });

  it('bounds six concurrent requests with hung providers and queue, and clears response timers', async () => {
    const controller = createController();
    (controller as any).workosService.checkAvailability.mockImplementation(hanging);
    (controller as any).proofStorageService.checkR2Availability.mockImplementation(hanging);
    (controller as any).jobsService.getQueueStatus.mockImplementation(hanging);
    const requests = Array.from({ length: 6 }, () => observe(controller));
    await vi.advanceTimersByTimeAsync(4_000);
    for (const request of requests) {
      expect(request.observed.settled).toBe(true);
      expect(request.response.status).toHaveBeenCalledWith(503);
      expect(request.observed.result.missingCritical).toEqual(expect.arrayContaining(['workos', 'storage', 'redis']));
    }
    expect((controller as any).workosService.checkAvailability).toHaveBeenCalledTimes(1);
    expect((controller as any).proofStorageService.checkR2Availability).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

});
