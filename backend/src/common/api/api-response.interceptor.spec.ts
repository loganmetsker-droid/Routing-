import { StreamableFile, type ExecutionContext } from '@nestjs/common';
import { firstValueFrom, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ApiResponseInterceptor } from './api-response.interceptor';

describe('download and JSON wire contracts', () => {
  const apply = (value: unknown) => {
    const ctx = { getType: () => 'http', switchToHttp: () => ({
      getRequest: () => ({ headers: {}, requestId: 'synthetic' }),
      getResponse: () => ({ setHeader: vi.fn() }),
    }) } as unknown as ExecutionContext;
    return firstValueFrom(new ApiResponseInterceptor().intercept(ctx, { handle: () => of(value) }));
  };
  it.each(['location:acknowledged', 'error'])('preserves the socket event %s without an HTTP envelope', async (event) => {
    const ctx = { getType: () => 'ws' } as unknown as ExecutionContext;
    const message = { event, data: { vehicleId: 'vehicle' } };
    const result = new ApiResponseInterceptor().intercept(ctx, { handle: () => of(message) });
    expect(await firstValueFrom(result)).toBe(message);
  });
  it('streams the original attachment unchanged', async () => {
    const file = new StreamableFile(Buffer.from('synthetic file'));
    expect(await apply(file)).toBe(file);
  });
  it('still envelopes regular API records and paged lists', async () => {
    expect(await apply({ job: { id: 'example' } })).toMatchObject({ data: { job: { id: 'example' } }, error: null });
    expect(await apply({ routes: [{ id: 'example' }], driver: { id: 'driver' } }))
      .toMatchObject({ data: { items: [{ id: 'example' }], total: 1, driver: { id: 'driver' } } });
  });
});
