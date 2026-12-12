import { MODULE_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  DiskHealthIndicator,
  HealthCheckService,
  MemoryHealthIndicator,
  TypeOrmHealthIndicator,
} from '@nestjs/terminus';
import type { AddressInfo } from 'node:net';
import { RuntimeStatusService } from '../../common/runtime/runtime-status.service';
import { HealthModule } from './health.module';

describe('public stream route removal', () => {
  it('does not register either stream URL while keeping health ping available', async () => {
    const controllers = Reflect.getMetadata(
      MODULE_METADATA.CONTROLLERS,
      HealthModule,
    );
    const module = await Test.createTestingModule({
      controllers,
      providers: [
        { provide: HealthCheckService, useValue: {} },
        { provide: TypeOrmHealthIndicator, useValue: {} },
        { provide: MemoryHealthIndicator, useValue: {} },
        { provide: DiskHealthIndicator, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: RuntimeStatusService, useValue: { getSummary: () => ({}) } },
      ],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api', { exclude: ['health', 'graphql'] });

    try {
      await app.listen(0, '127.0.0.1');
      const port = (app.getHttpServer().address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      for (const path of ['/stream-route', '/api/stream-route']) {
        const abort = new AbortController();
        const response = await fetch(`${base}${path}`, { signal: abort.signal });
        abort.abort();
        expect(response.status, path).toBe(404);
      }

      const ping = await fetch(`${base}/api/health/ping`);
      expect(ping.status).toBe(200);
      expect((await ping.json()).status).toBe('ok');
    } finally {
      await app.close();
    }
  });
});
