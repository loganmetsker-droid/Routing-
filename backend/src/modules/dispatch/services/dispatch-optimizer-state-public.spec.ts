import { describe, expect, it, vi } from 'vitest';
import { DispatchOptimizerStateService } from './dispatch-optimizer-state.service';
import type { DispatchEvent } from '../entities/dispatch-event.entity';
import type { DispatchEventsService } from './dispatch-events.service';
import type { Repository } from 'typeorm';
import { DispatchController } from '../dispatch.controller';
import { DispatchService } from '../dispatch.service';

const privateFailure = 'Job foreign-uuid failed at http://internal-router:8000/optimize';
const publicFailure = 'Optimization service is temporarily unavailable.';

function makeState(persisted: Partial<DispatchEvent>[] = []) {
  const find = vi.fn().mockResolvedValue(persisted);
  const log = vi.fn().mockResolvedValue(undefined);
  const state = new DispatchOptimizerStateService(
    { find } as unknown as Repository<DispatchEvent>,
    { log } as unknown as DispatchEventsService,
  );
  return { state, log };
}

describe('public optimizer diagnostic boundary', () => {
  it('keeps raw failure details out of shared health, events and persisted dispatch logs', async () => {
    const { state, log } = makeState();
    await state.markFailure(privateFailure);

    expect(state.getHealth()).toMatchObject({ status: 'degraded', message: publicFailure });
    expect((await state.getEvents())[0]).toMatchObject({
      code: 'ROUTING_SERVICE_FAILURE', message: publicFailure, fallbackUsed: true,
    });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      code: 'ROUTING_SERVICE_FAILURE', message: publicFailure,
    }));
  });

  it('redacts raw historical persisted optimizer events on read', async () => {
    const { state } = makeState([{
      source: 'optimizer', level: 'error', code: 'ROUTING_SERVICE_FAILURE',
      message: privateFailure, payload: { fallbackUsed: true },
      createdAt: new Date('2026-01-01T00:00:00Z'),
    }]);

    expect((await state.getEvents())[0]).toMatchObject({
      code: 'ROUTING_SERVICE_FAILURE', message: publicFailure, fallbackUsed: true,
    });
  });

  it('preserves healthy status and successful event semantics', async () => {
    const { state, log } = makeState();
    await state.markSuccess();

    expect(state.getHealth()).toMatchObject({
      status: 'healthy', circuitOpen: false,
      message: 'Optimization service is responding normally.',
    });
    expect((await state.getEvents())[0]).toMatchObject({
      code: 'ROUTING_SERVICE_OK', message: 'Optimization service call succeeded.',
      fallbackUsed: false,
    });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ code: 'ROUTING_SERVICE_OK' }));
  });

  it('uses the redacted state in route, health and events responses', async () => {
    const { state } = makeState([{
      source: 'optimizer', level: 'error', code: 'ROUTING_SERVICE_FAILURE',
      message: privateFailure, payload: { fallbackUsed: true },
      createdAt: new Date('2026-01-01T00:00:00Z'),
    }]);
    await state.markFailure(privateFailure);
    const dispatch = Object.create(DispatchService.prototype) as DispatchService;
    Reflect.set(dispatch, 'optimizerState', state);
    Reflect.set(dispatch, 'routePresentation', { presentRoute: () => ({ id: 'route-own' }) });
    Reflect.set(dispatch, 'findOne', vi.fn().mockResolvedValue({ id: 'route-own' }));
    const controller = new DispatchController(dispatch, undefined as never, undefined as never);

    expect(controller.getOptimizerHealth().message).toBe(publicFailure);
    expect((await controller.getOptimizerEvents('10')).events[0].message).toBe(publicFailure);
    expect((await controller.findOne({ user: { organizationId: 'org-own' } }, 'route-own'))
      .optimizerHealth.message).toBe(publicFailure);
  });
});
