import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Nest/GraphQL decorators need compiled TypeScript metadata, as in the HTTP suites.
const require = createRequire(join(process.cwd(), 'package.json'));
const { DispatchController } = require(join(process.cwd(), 'dist/backend/src/modules/dispatch/dispatch.controller.js'));
const principal = { user: { userId: 'synthetic-operator', organizationId: 'org-a', roles: ['DISPATCHER'] } };
const route = { id: 'route-a', status: 'pending', vehicleId: 'vehicle-a' };
const reroute = { id: 'reroute-a', status: 'pending' };
const cases = [
  ['create', 'create', [{ vehicleId: 'vehicle-a' }]],
  ['partialUpdate', 'update', ['route-a', { status: 'pending' }]],
  ['assignDriver', 'assignDriver', ['route-a', { driverId: 'driver-a' }]],
  ['requestReroute', 'requestReroute', ['route-a', { action: 'reroute' }]],
  ['approveReroute', 'approveReroute', ['route-a', 'reroute-a', {}]],
  ['rejectReroute', 'rejectReroute', ['route-a', 'reroute-a', {}]],
  ['applyReroute', 'applyReroute', ['route-a', 'reroute-a', {}]],
] as const;

function fixture(serviceMethod: string) {
  const record = vi.fn();
  const operation = vi.fn().mockResolvedValue(serviceMethod.includes('Reroute') ? reroute : route);
  const service = { [serviceMethod]: operation, findOne: vi.fn().mockResolvedValue(route),
    presentRoute: vi.fn((value) => value), getOptimizerHealth: vi.fn(() => ({ status: 'test' })) };
  return { controller: new DispatchController(service, {}, { record }), operation, record };
}

describe('Dispatch audit outcome and organization', () => {
  it.each(cases)('%s attaches the authenticated organization after success', async (handler, method, args) => {
    const { controller, operation, record } = fixture(method);
    const result = await controller[handler](principal, ...args);
    expect(result.route).toEqual(route);
    expect(operation).toHaveBeenCalledOnce();
    expect(operation.mock.calls[0].at(-1)).toEqual(principal.user);
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0][0]).toMatchObject({ actorId: principal.user.userId,
      metadata: { organizationId: principal.user.organizationId } });
  });

  it.each(cases)('%s does not record success when the operation rejects', async (handler, method, args) => {
    const { controller, operation, record } = fixture(method);
    const rejection = new Error('synthetic operation denial');
    operation.mockRejectedValueOnce(rejection);
    await expect(controller[handler](principal, ...args)).rejects.toBe(rejection);
    expect(record).not.toHaveBeenCalled();
  });

  it('does not announce a pending PATCH as a successful update', async () => {
    const { controller, operation, record } = fixture('update');
    let finish!: (value: typeof route) => void;
    operation.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const pending = controller.partialUpdate(principal, route.id, { status: 'pending' });
    expect(record).not.toHaveBeenCalled();
    finish(route);
    expect((await pending).route).toEqual(route);
    expect(record).toHaveBeenCalledOnce();
  });
});
