import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RouteRunMessageDto, StopReasonDto } from './route-run-actions.dto';

describe('StopReasonDto', () => {
  it.each(['   ', '\t\n\u00a0', 'x'.repeat(501)])('rejects a blank or overlong stop reason (%#)', async (reason) => {
    const errors = await validate(plainToInstance(StopReasonDto, { reason }));
    expect(errors.map(error => error.property)).toEqual(['reason']);
  });

  it.each(['X', 'Dock closed\nTry tomorrow', 'x'.repeat(500)])('accepts a nonblank reason within bounds (%#)', async (reason) => {
    expect(await validate(plainToInstance(StopReasonDto, { reason }))).toEqual([]);
  });
});

async function validateDto(input: unknown) {
  const instance = plainToInstance(RouteRunMessageDto, input);
  return {
    instance,
    errors: await validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  };
}

describe('RouteRunMessageDto', () => {
  it('trims body values', async () => {
    const { instance, errors } = await validateDto({ body: '  hello  ' });
    expect(errors).toHaveLength(0);
    expect(instance.body).toBe('hello');
  });

  it('rejects blank bodies', async () => {
    const { errors } = await validateDto({ body: '   ' });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.property).toBe('body');
  });

  it('accepts an optional stop id', async () => {
    const { errors } = await validateDto({
      body: 'note',
      routeRunStopId: '4d1f1b8a-84bf-4ea0-a6bc-9116300df06a',
    });
    expect(errors).toHaveLength(0);
  });

  it('rejects invalid stop ids', async () => {
    const { errors } = await validateDto({
      body: 'note',
      routeRunStopId: 'not-a-uuid',
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.property).toBe('routeRunStopId');
  });

  it('rejects unknown properties', async () => {
    const { errors } = await validateDto({
      body: 'hello',
      extra: 'nope',
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.property).toBe('extra');
  });
});
