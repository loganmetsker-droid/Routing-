import { describe, expect, it, vi } from 'vitest';
import { Reflector } from '@nestjs/core';
import { ShiftsService } from './shifts.service';
import { ShiftsController } from './shifts.controller';
import { RolesGuard } from '../../common/guards/roles.guard';

function matches(row: any, where: any): boolean {
  if (Array.isArray(where)) return where.some((part) => matches(row, part));
  return Object.entries(where).every(([key, value]: [string, any]) => {
    if (value?._type === 'isNull') return row[key] == null;
    if (value instanceof Date) return String(row[key]) === String(value);
    return typeof value === 'object' ? matches(row[key] || {}, value) : row[key] === value;
  });
}

describe('Shift tenant boundary', () => {
  const actor = { organizationId: 'org-a' };
  function fixture() {
    const rows = [
      { id: 'own', driver: actor, vehicle: actor, vehicleId: 'va', status: 'scheduled', shiftDate: new Date('2026-09-05') },
      { id: 'no-vehicle', driver: actor, vehicleId: null, status: 'in_progress', shiftDate: new Date('2026-09-05') },
      { id: 'foreign', driver: { organizationId: 'org-b' }, vehicleId: null, status: 'scheduled' },
      { id: 'bad-relation', driver: actor, vehicle: { organizationId: 'org-b' }, vehicleId: 'vb', status: 'scheduled' },
    ];
    const repo: any = {
      find: vi.fn(async ({ where }) => rows.filter((row) => matches(row, where))),
      findOne: vi.fn(async ({ where }) => rows.find((row) => matches(row, where)) || null),
      count: vi.fn(async ({ where }) => rows.filter((row) => matches(row, where)).length),
      save: vi.fn(async (row) => row),
    };
    const drivers = { findOne: vi.fn(async () => null) };
    const vehicles = { findOne: vi.fn(async () => null) };
    const repositories = { Organization: { findOne: vi.fn(async () => actor) }, Driver: drivers, Vehicle: vehicles, Shift: repo };
    repo.manager = { getRepository: (entity: any) => repositories[entity.name],
      transaction: (_level: string, work: any) => work(repo.manager) };
    return { service: new ShiftsService(repo), repo, drivers, vehicles };
  }
  it('scopes lists, active/status/date filters and every count', async () => {
    const { service } = fixture();
    expect((await service.findAll(actor)).map((row) => row.id)).toEqual(['own', 'no-vehicle']);
    expect((await service.findByStatus('scheduled', actor)).map((row) => row.id)).toEqual(['own']);
    expect(await service.findByDate('2026-09-05', actor)).toHaveLength(2);
    expect(await service.getActiveShifts(actor)).toHaveLength(2);
    expect(await service.getStatistics(actor)).toMatchObject({ total: 2, scheduled: 1, inProgress: 1 });
  });
  it('denies foreign reads and mutations without writing', async () => {
    const { service, repo } = fixture();
    for (const id of ['foreign', 'bad-relation']) {
      await expect(service.findOne(id, actor)).rejects.toThrow('not found');
      await expect(service.startShift(id, actor)).rejects.toThrow('not found');
      await expect(service.endShift(id, actor)).rejects.toThrow('not found');
      await expect(service.cancelShift(id, 'test', actor)).rejects.toThrow('not found');
    }
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('requires scope on every public service entry point', async () => {
    const { service } = fixture();
    const calls = [() => service.findAll(), () => service.findOne('own'), () => service.getStatistics(),
      () => service.getActiveShifts(), () => service.findByStatus('scheduled'), () => service.findByDate('2026-09-05'),
      () => service.startShift('own'), () => service.endShift('own'), () => service.cancelShift('own'),
      () => service.create({ driverId: 'd' } as any)];
    for (const call of calls) await expect(call()).rejects.toThrow('Organization scope required');
  });
  it('validates new driver and vehicle references in tenant before save', async () => {
    const { service, drivers, vehicles, repo } = fixture();
    const input: any = { driverId: 'foreign', vehicleId: 'foreign-vehicle' };
    await expect(service.create(input, actor)).rejects.toThrow('not found');
    expect(drivers.findOne).toHaveBeenCalledWith({ where: { id: 'foreign', organizationId: 'org-a' } });
    drivers.findOne.mockResolvedValue({ id: 'owned-driver' } as any);
    await expect(service.create(input, actor)).rejects.toThrow('not found');
    expect(vehicles.findOne).toHaveBeenCalledWith({ where: { id: 'foreign-vehicle', organizationId: 'org-a' } });
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('enforces operator writes and viewer reads at the real guard', () => {
    const guard = new RolesGuard(new Reflector());
    for (const method of ['create', 'startShift', 'endShift', 'cancelShift', 'findAll']) {
      for (const role of ['DRIVER', 'VIEWER', 'DISPATCHER']) {
        const context: any = { getType: () => 'http', getClass: () => ShiftsController,
          getHandler: () => (ShiftsController.prototype as any)[method],
          switchToHttp: () => ({ getRequest: () => ({ user: { roles: [role] } }) }) };
        if (role === 'DRIVER' || (role === 'VIEWER' && method !== 'findAll')) {
          expect(() => guard.canActivate(context)).toThrow('Insufficient permissions');
        } else expect(guard.canActivate(context)).toBe(true);
      }
    }
  });
  it('controller passes authenticated actor into each service call', async () => {
    const service: any = Object.fromEntries(['create', 'findAll', 'findByStatus', 'findByDate', 'getActiveShifts', 'getStatistics', 'findOne', 'startShift', 'endShift', 'cancelShift'].map((name) => [name, vi.fn()]));
    const controller = new ShiftsController(service);
    const req = { user: actor };
    await controller.create({} as any, req);
    await controller.findAll(req); await controller.findAll(req, 'scheduled'); await controller.findAll(req, undefined, '2026-09-05');
    await controller.getActiveShifts(req); await controller.getStatistics(req); await controller.findOne('id', req);
    await controller.startShift('id', req); await controller.endShift('id', req); await controller.cancelShift(req, 'id', 'reason');
    for (const method of Object.values(service) as any[]) {
      expect(method.mock.calls[0].at(-1)).toEqual(actor);
    }
  });
});
