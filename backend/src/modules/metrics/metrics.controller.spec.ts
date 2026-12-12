import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

describe('public Prometheus endpoint', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('does not collect or return fleet metrics when the server token is missing', async () => {
    vi.stubEnv('METRICS_TOKEN', '');
    const getMetrics = vi.fn().mockResolvedValue('fleet_vehicle_id{vehicle_id="private"} 1');
    const controller = new MetricsController({ getMetrics } as never);

    await expect(controller.getMetrics({ headers: {} })).rejects.toThrow('Missing or invalid metrics token');
    await expect(controller.getMetrics({ headers: { 'x-metrics-token': 'attacker-token' } }))
      .rejects.toThrow('Missing or invalid metrics token');
    expect(getMetrics).not.toHaveBeenCalled();
  });

  it('returns metrics only with the configured token', async () => {
    vi.stubEnv('METRICS_TOKEN', 'configured-metrics-token');
    const getMetrics = vi.fn().mockResolvedValue('fleet_up 1');
    const controller = new MetricsController({ getMetrics } as never);

    await expect(controller.getMetrics({ headers: { authorization: 'Bearer wrong-token' } }))
      .rejects.toThrow('Missing or invalid metrics token');
    await expect(controller.getMetrics({ headers: { authorization: 'Bearer configured-metrics-token' } }))
      .resolves.toBe('fleet_up 1');
    expect(getMetrics).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP 401 without a token and never invokes the metrics collector', async () => {
    vi.stubEnv('METRICS_TOKEN', '');
    const getMetrics = vi.fn().mockResolvedValue('fleet_up 1');
    const module = await Test.createTestingModule({
      controllers: [MetricsController],
      providers: [{ provide: MetricsService, useValue: { getMetrics } }],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    try {
      await app.init();
      await request(app.getHttpServer()).get('/api/metrics').expect(401);
      expect(getMetrics).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
