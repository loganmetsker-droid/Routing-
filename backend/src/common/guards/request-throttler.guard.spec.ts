import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Reflector } from '@nestjs/core';
import { SkipThrottle, ThrottlerStorageService } from '@nestjs/throttler';
import { RequestThrottlerGuard } from './request-throttler.guard';

describe('RequestThrottlerGuard context adapter', () => {
  class SyntheticController { read() {} }

  it.each(['http', 'graphql'])('preserves rate enforcement and IP separation for %s', async type => {
    const storage = new ThrottlerStorageService();
    const guard = new RequestThrottlerGuard([{ ttl: 60_000, limit: 2 }], storage, new Reflector());
    await guard.onModuleInit();
    const response = { header: vi.fn() };
    const context = (ip: string) => {
      const req = { ip, headers: {} };
      const args = type === 'http' ? [req, response] : [undefined, {}, { req, res: response }, {}];
      const ctx = new ExecutionContextHost(args, SyntheticController, SyntheticController.prototype.read);
      ctx.setType(type);
      return ctx;
    };
    try {
      await expect(guard.canActivate(context('127.0.0.1'))).resolves.toBe(true);
      await expect(guard.canActivate(context('127.0.0.1'))).resolves.toBe(true);
      await expect(guard.canActivate(context('127.0.0.1'))).rejects.toMatchObject({ status: 429 });
      expect(response.header).toHaveBeenCalledWith('Retry-After', expect.any(Number));
      await expect(guard.canActivate(context('127.0.0.2'))).resolves.toBe(true);
    } finally { storage.onApplicationShutdown(); }
  });

  it('throttles socket events by handshake address, independent of event fields', async () => {
    const storage = new ThrottlerStorageService();
    const guard = new RequestThrottlerGuard([{ ttl: 60_000, limit: 1 }], storage, new Reflector());
    await guard.onModuleInit();
    const context = (address: string, ip: string) => {
      const ctx = new ExecutionContextHost([{ handshake: { address, headers: {} } }, { ip }],
        SyntheticController, SyntheticController.prototype.read);
      ctx.setType('ws');
      return ctx;
    };
    try {
      await expect(guard.canActivate(context('127.0.0.1', 'one'))).resolves.toBe(true);
      await expect(guard.canActivate(context('127.0.0.1', 'two'))).rejects.toMatchObject({ status: 429 });
      await expect(guard.canActivate(context('127.0.0.2', 'two'))).resolves.toBe(true);
    } finally { storage.onApplicationShutdown(); }
  });

  it('retains explicit SkipThrottle metadata for existing public health endpoints', async () => {
    class HealthController { health() {} }
    SkipThrottle()(HealthController.prototype, 'health', Object.getOwnPropertyDescriptor(HealthController.prototype, 'health')!);
    const storage = new ThrottlerStorageService();
    const guard = new RequestThrottlerGuard([{ ttl: 60_000, limit: 1 }], storage, new Reflector());
    await guard.onModuleInit();
    const ctx = new ExecutionContextHost([{}, {}], HealthController, HealthController.prototype.health);
    ctx.setType('http');
    try {
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
      expect(storage.storage.size).toBe(0);
    } finally { storage.onApplicationShutdown(); }
  });
});
