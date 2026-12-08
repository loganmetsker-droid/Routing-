import { describe, expect, it, vi } from 'vitest';
import { DispatchWorker } from './dispatch.worker';

describe('DispatchWorker tenant boundaries', () => {
  it('groups scheduled work by organization and never requests unowned records', async () => {
    const clauses: string[] = [];
    const jobs = [
      { id: 'job-a', organizationId: 'org-a' },
      { id: 'job-b', organizationId: 'org-b' },
    ];
    const query = {
      where: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      andWhere: vi.fn((clause: string) => { clauses.push(clause); return query; }),
      orderBy: vi.fn().mockReturnThis(), addOrderBy: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
      getMany: vi.fn(async () => jobs),
    };
    const vehicles = {
      find: vi.fn(async ({ where }: any) => [{ id: `vehicle-${where.organizationId}`, organizationId: where.organizationId }]),
    };
    const dispatchService = {
      create: vi.fn(async (payload: any, actor: any) => ({ id: `route-${actor.organizationId}`, organizationId: actor.organizationId, ...payload })),
      startRoute: vi.fn(async (id: string, actor: any) => ({ id, organizationId: actor.organizationId })),
    };
    const runtime = {
      registerWorker: vi.fn(), touchWorkerHeartbeat: vi.fn(), markWorkerRunStarted: vi.fn(), markWorkerRunCompleted: vi.fn(), markWorkerRunFailed: vi.fn(),
    };
    const worker = new DispatchWorker(
      vehicles as any,
      { createQueryBuilder: vi.fn(() => query) } as any,
      { get: vi.fn() } as any,
      dispatchService as any,
      { emitRouteCreated: vi.fn(), emitVehicleStatusUpdate: vi.fn() } as any,
      runtime as any,
    );

    const result = await worker.handleAutoDispatch();

    expect(clauses).toContain('job.organization_id IS NOT NULL');
    expect(clauses).toContain('job.auto_dispatch_held_at IS NULL');
    expect(vehicles.find).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'available', organizationId: 'org-a' } }));
    expect(vehicles.find).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'available', organizationId: 'org-b' } }));
    expect(dispatchService.create).toHaveBeenCalledTimes(2);
    for (const [payload, actor] of dispatchService.create.mock.calls) {
      expect(payload.vehicleId).toBe(`vehicle-${actor.organizationId}`);
      expect(actor.roles).toEqual(['DISPATCHER']);
    }
    expect(result.routesCreated).toBe(2);
    expect(result.routesStarted).toBe(0);
    expect(dispatchService.startRoute).not.toHaveBeenCalled();
  });

  it('limits a customer-triggered run to that customer organization', async () => {
    const clauses: Array<{ clause: string; params?: Record<string, string> }> = [];
    const query = {
      where: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      andWhere: vi.fn((clause: string, params?: Record<string, string>) => {
        clauses.push({ clause, params });
        return query;
      }),
      orderBy: vi.fn().mockReturnThis(), addOrderBy: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
      getMany: vi.fn(async () => [
        { id: 'job-a', organizationId: 'org-a' },
        { id: 'job-b', organizationId: 'org-b' },
      ]),
    };
    const vehicles = {
      find: vi.fn(async ({ where }: any) => [{ id: `vehicle-${where.organizationId}`, organizationId: where.organizationId }]),
    };
    const dispatchService = {
      create: vi.fn(async (_payload: any, actor: any) => ({ id: `route-${actor.organizationId}`, organizationId: actor.organizationId })),
      startRoute: vi.fn(async (id: string, actor: any) => ({ id, organizationId: actor.organizationId })),
    };
    const runtime = {
      registerWorker: vi.fn(), touchWorkerHeartbeat: vi.fn(), markWorkerRunStarted: vi.fn(), markWorkerRunCompleted: vi.fn(), markWorkerRunFailed: vi.fn(),
    };
    const worker = new DispatchWorker(
      vehicles as any,
      { createQueryBuilder: vi.fn(() => query) } as any,
      { get: vi.fn() } as any,
      dispatchService as any,
      { emitRouteCreated: vi.fn(), emitVehicleStatusUpdate: vi.fn() } as any,
      runtime as any,
    );

    const result = await worker.manualDispatch('distance', 'org-a');

    expect(clauses).toContainEqual({ clause: 'job.organization_id = :organizationId', params: { organizationId: 'org-a' } });
    expect(clauses).not.toContainEqual(expect.objectContaining({ clause: 'job.auto_dispatch_held_at IS NULL' }));
    expect(dispatchService.create).toHaveBeenCalledTimes(1);
    expect(dispatchService.create).toHaveBeenCalledWith(expect.objectContaining({ jobIds: ['job-a'] }), expect.objectContaining({ organizationId: 'org-a' }));
    expect(vehicles.find).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org-b' }) }));
    expect(result.routeIds).toEqual(['route-org-a']);
    expect(result.routesStarted).toBe(0);
    expect(dispatchService.startRoute).not.toHaveBeenCalled();
    await expect(worker.manualDispatch('distance', '')).rejects.toThrow('Organization context required');
    expect(query.getMany).toHaveBeenCalledTimes(1);
  });
});
