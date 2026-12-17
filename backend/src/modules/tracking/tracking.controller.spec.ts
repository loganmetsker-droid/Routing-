import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { TrackingController } from './tracking.controller';
import { ForbiddenException } from '@nestjs/common';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';

describe('TrackingController history contract', () => {
  it('applies fleet-read RBAC to every REST tracking read', () => {
    for (const method of ['overview', 'history', 'readiness'] as const) {
      expect(Reflect.getMetadata(ROLES_KEY, TrackingController.prototype[method]))
        .toEqual(['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER']);
    }
  });

  it('returns a bounded, chronological, organization-scoped replay contract', async () => {
    const points = [
      {
        vehicleId: 'vehicle-1',
        latitude: 39.7,
        longitude: -105,
        timestamp: '2026-08-04T12:00:00.000Z',
      },
      {
        vehicleId: 'vehicle-1',
        latitude: 39.8,
        longitude: -104.9,
        timestamp: '2026-08-04T12:05:00.000Z',
      },
    ];
    const trackingService = {
      getActiveVehicleLocationHistory: vi.fn(async () => points),
    };
    const controller = new TrackingController(trackingService as never);

    const response = await controller.history(
      { user: { organizationId: 'org-1', roles: ['DISPATCHER'] } },
      'vehicle-1',
      999,
    );

    expect(trackingService.getActiveVehicleLocationHistory).toHaveBeenCalledWith(
      'vehicle-1',
      168,
      'org-1',
    );
    expect(response).toMatchObject({
      vehicleId: 'vehicle-1',
      organizationId: 'org-1',
      rangeHours: 168,
      count: 2,
      pointLimit: 1000,
      pointLimitReached: false,
      order: 'ascending',
      source: 'telemetry',
      oldestAt: '2026-08-04T12:00:00.000Z',
      newestAt: '2026-08-04T12:05:00.000Z',
    });
  });

  it('denies a driver tenant-wide overview and another vehicle history', async () => {
    const trackingService = {
      getActiveOverview: vi.fn(),
      getActiveVehicleLocationHistory: vi.fn(),
    };
    const controller = new TrackingController(trackingService as never);
    const driver = { user: { organizationId: 'org-1', roles: ['DRIVER'] } };

    await expect(controller.overview(driver)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.history(driver, 'other-vehicle')).rejects.toBeInstanceOf(ForbiddenException);
    expect(trackingService.getActiveOverview).not.toHaveBeenCalled();
    expect(trackingService.getActiveVehicleLocationHistory).not.toHaveBeenCalled();
  });
});
