import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { TrackingService } from './tracking.service';
import { TelemetryAdmissionService } from './telemetry-admission.service';
import type { Repository } from 'typeorm';
import { Route } from '../dispatch/entities/route.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Telemetry } from './entities/telemetry.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

function repo(overrides: Record<string, unknown> = {}) {
  return {
    findOne: vi.fn(),
    update: vi.fn(),
    create: vi.fn((value) => value),
    save: vi.fn(async (value) => ({ ...value, timestamp: value.timestamp ?? new Date() })),
    createQueryBuilder: vi.fn(),
    count: vi.fn(),
    ...overrides,
  } as any;
}

// These service fixtures share driver identifiers, not a Redis admission bucket.
// Use the real limiter per fixture; the Redis suite covers cross-instance quotas.
function trackingService(telemetry: Repository<Telemetry>, vehicles: Repository<Vehicle>, drivers: Repository<Driver>) {
  return new TrackingService(telemetry, vehicles, drivers, new TelemetryAdmissionService({ production: false }));
}

const routeRunId = '018f3b8d-4d2f-4a56-9a2b-123456789abc';

function ingestFixture(existingTimestamps: string[] = []) {
  const vehicle: any = { id: 'vehicle-1', organizationId: 'org-1' };
  const telemetryRows: any[] = existingTimestamps.map((timestamp) => ({
    vehicleId: vehicle.id,
    location: { lat: 40, lng: -104 },
    timestamp: new Date(timestamp),
  }));
  const transactionVehicleRepository = {
    findOne: vi.fn(async () => vehicle),
    update: vi.fn(async (_id: string, patch: Record<string, unknown>) => Object.assign(vehicle, patch)),
  };
  const transactionOrganizationRepository = {
    findOne: vi.fn(async () => ({ id: 'org-1' })),
  };
  const transactionAccessRepository = {
    findOne: vi.fn(async () => null),
  };
  const transactionDriverRepository = {
    findOne: vi.fn(async () => ({
      id: 'driver-1', organizationId: 'org-1', email: 'driver@example.test', currentVehicleId: 'vehicle-1',
    })),
  };
  const transactionTelemetryRepository = {
    findOne: vi.fn(async (options?: { where?: { timestamp?: Date | { value?: Date }; location?: { lat: number; lng: number } } }) => {
      if (options?.where?.location) {
        const exactTimestamp = options.where.timestamp as Date;
        return telemetryRows.find((row) => row.timestamp.getTime() === exactTimestamp.getTime() &&
          row.location.lat === options.where?.location?.lat &&
          row.location.lng === options.where?.location?.lng) ?? null;
      }
      const cutoff = options?.where?.timestamp?.value;
      return telemetryRows
        .filter((row) => !cutoff || row.timestamp.getTime() <= cutoff.getTime())
        .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())[0] ?? null;
    }),
    create: vi.fn((value) => value),
    save: vi.fn(async (value) => { telemetryRows.push(value); return value; }),
  };
  const routes = repo({ findOne: vi.fn(async () => ({ id: routeRunId, driverId: 'driver-1' })) });
  const manager = {
    getRepository: vi.fn((entity: unknown) => entity === Route ? routes : entity === Vehicle
      ? transactionVehicleRepository
      : entity === Organization
        ? transactionOrganizationRepository
        : entity === OrganizationServiceAccess
          ? transactionAccessRepository
          : entity === Driver
            ? transactionDriverRepository
          : transactionTelemetryRepository),
  };
  const vehicleRepository = repo({ findOne: vi.fn(async () => vehicle) });
  const telemetryRepository = repo({ manager: { transaction: vi.fn(async (callback) => callback(manager)) } });
  const driverRepository = repo({ findOne: vi.fn(async () => ({
    id: 'driver-1', organizationId: 'org-1', email: 'driver@example.test', currentVehicleId: 'vehicle-1',
  })) });
  const service = trackingService(telemetryRepository, vehicleRepository, driverRepository);
  const actor = { email: 'driver@example.test', organizationId: 'org-1', roles: ['DRIVER'] };
  return { service, actor, vehicle, telemetryRows, manager, routes, transactionVehicleRepository,
    transactionOrganizationRepository, transactionAccessRepository,
    transactionDriverRepository, transactionTelemetryRepository, telemetryRepository };
}

describe('TrackingService telemetry ingest authorization', () => {
  it.each([
    { lat: 91, lng: 0 },
    { lat: -91, lng: 0 },
    { lat: 0, lng: 181 },
    { lat: 0, lng: -181 },
    { lat: Number.POSITIVE_INFINITY, lng: 0 },
  ])('rejects impossible GPS coordinates before writing telemetry: %j', async ({ lat, lng }) => {
    const vehicleRepository = repo();
    const telemetryRepository = repo();
    const service = trackingService(telemetryRepository, vehicleRepository, repo());
    await expect(service.ingestTelemetry({ vehicleId: 'vehicle-1', lat, lng, organizationId: 'org-1' }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(vehicleRepository.update).not.toHaveBeenCalled();
    expect(telemetryRepository.save).not.toHaveBeenCalled();
  });

  it.each([undefined, 'bad-id', routeRunId])('refuses a missing or inactive route %s without moving the truck', async id => {
    const { service, actor, routes, telemetryRows, vehicle } = ingestFixture();
    routes.findOne.mockResolvedValue(null);
    await expect(service.ingestTelemetry({
      vehicleId: vehicle.id, lat: 41, lng: -87, metadata: { routeRunId: id },
    }, actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(telemetryRows).toHaveLength(0);
    expect(vehicle.currentLocation).toBeUndefined();
  });

  it.each([-1, NaN, Infinity, '20'])('rejects invalid accuracy %s before writing', async accuracyMeters => {
    const { service, actor, vehicle, telemetryRows } = ingestFixture();
    await expect(service.ingestTelemetry({
      vehicleId: vehicle.id, lat: 41, lng: -87, metadata: { routeRunId, accuracyMeters },
    }, actor)).rejects.toBeInstanceOf(BadRequestException);
    expect(telemetryRows).toHaveLength(0);
  });

  it('allows a driver to ingest telemetry for their assigned vehicle', async () => {
    const { service, actor, telemetryRepository, transactionVehicleRepository,
      transactionOrganizationRepository, transactionDriverRepository } = ingestFixture();

    await expect(
      service.ingestTelemetry(
        {
          metadata: { routeRunId }, vehicleId: 'vehicle-1',
          lat: 41,
          lng: -87,
          organizationId: 'org-1',
        },
        actor,
      ),
    ).resolves.toMatchObject({ vehicleId: 'vehicle-1', currentPositionUpdated: true });
    expect(telemetryRepository.manager.transaction).toHaveBeenCalledOnce();
    expect(transactionOrganizationRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'org-1' }, lock: { mode: 'pessimistic_write' },
    });
    expect(transactionVehicleRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'vehicle-1' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(transactionDriverRepository.findOne).toHaveBeenCalledWith({
      where: { email: actor.email, organizationId: actor.organizationId },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('rejects a GPS point when the locked driver assignment has changed', async () => {
    const { service, actor, transactionDriverRepository, transactionTelemetryRepository,
      transactionVehicleRepository } = ingestFixture();
    transactionDriverRepository.findOne.mockResolvedValueOnce({
      id: 'driver-1', organizationId: 'org-1', email: actor.email, currentVehicleId: null,
    });
    await expect(service.ingestTelemetry({
      metadata: { routeRunId }, vehicleId: 'vehicle-1', organizationId: 'org-1', lat: 41, lng: -87,
    }, actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(transactionTelemetryRepository.save).not.toHaveBeenCalled();
    expect(transactionVehicleRepository.update).not.toHaveBeenCalled();
  });

  it('does not persist telemetry when service was suspended before the write transaction', async () => {
    const { service, actor, transactionAccessRepository, transactionVehicleRepository,
      transactionTelemetryRepository } = ingestFixture();
    transactionAccessRepository.findOne.mockResolvedValueOnce({ organizationId: 'org-1', status: 'suspended' });
    await expect(service.ingestTelemetry({
      metadata: { routeRunId }, vehicleId: 'vehicle-1', organizationId: 'org-1', lat: 41, lng: -87,
    }, actor)).rejects.toThrow('Customer service is unavailable');
    expect(transactionVehicleRepository.findOne).not.toHaveBeenCalled();
    expect(transactionTelemetryRepository.save).not.toHaveBeenCalled();
  });

  it('rejects telemetry more than five minutes in the future before any write', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-29T12:00:00.000Z'));
    const { service, actor, telemetryRepository } = ingestFixture();
    try {
      await expect(service.ingestTelemetry({
        metadata: { routeRunId }, vehicleId: 'vehicle-1', lat: 41, lng: -87,
        timestamp: '2026-09-29T12:05:00.001Z', organizationId: 'org-1',
      }, actor)).rejects.toBeInstanceOf(BadRequestException);
      expect(telemetryRepository.manager.transaction).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects malformed timestamps before entering the persistence transaction', async () => {
    const { service, actor, telemetryRepository } = ingestFixture();
    await expect(service.ingestTelemetry({
      metadata: { routeRunId }, vehicleId: 'vehicle-1', lat: 41, lng: -87,
      timestamp: 'not-a-date', organizationId: 'org-1',
    }, actor)).rejects.toBeInstanceOf(BadRequestException);
    expect(telemetryRepository.manager.transaction).not.toHaveBeenCalled();
  });

  it('accepts the exact five-minute future-skew boundary', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-29T12:00:00.000Z'));
    const { service, actor } = ingestFixture();
    try {
      await expect(service.ingestTelemetry({
        metadata: { routeRunId }, vehicleId: 'vehicle-1', lat: 41, lng: -87,
        timestamp: '2026-09-29T12:05:00.000Z', organizationId: 'org-1',
      }, actor)).resolves.toMatchObject({ currentPositionUpdated: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists a late offline point as history without replacing the newer vehicle fix', async () => {
    const { service, actor, vehicle, telemetryRows, transactionVehicleRepository } = ingestFixture([
      '2026-09-29T12:05:00.000Z',
    ]);
    const result = await service.ingestTelemetry({
      metadata: { routeRunId }, vehicleId: 'vehicle-1', lat: 39, lng: -105, timestamp: '2026-09-29T11:45:00.000Z',
      organizationId: 'org-1',
    }, actor);
    expect(telemetryRows).toHaveLength(2);
    expect(result).toMatchObject({ persisted: true, currentPositionUpdated: false });
    expect(transactionVehicleRepository.update).not.toHaveBeenCalled();
    expect(vehicle.currentLocation).toBeUndefined();
  });

  it('acknowledges an exact replay without adding another telemetry row or changing current position', async () => {
    const { service, actor, telemetryRows, transactionVehicleRepository } = ingestFixture();
    const input = {
      metadata: { routeRunId }, vehicleId: 'vehicle-1', lat: 39, lng: -105,
      timestamp: '2026-09-29T11:45:00.000Z', organizationId: 'org-1',
    };
    await service.ingestTelemetry(input, actor);
    const replay = await service.ingestTelemetry(input, actor);
    expect(telemetryRows).toHaveLength(1);
    expect(replay).toMatchObject({ persisted: false, duplicate: true, currentPositionUpdated: false });
    expect(transactionVehicleRepository.update).toHaveBeenCalledTimes(1);
  });

  it('ignores a pre-existing implausible future point when choosing whether a valid fix is newer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-29T12:00:00.000Z'));
    const { service, actor, vehicle, transactionTelemetryRepository } = ingestFixture([
      '2026-09-29T11:55:00.000Z', '2026-09-30T12:00:00.000Z',
    ]);
    try {
      const result = await service.ingestTelemetry({
        metadata: { routeRunId }, vehicleId: 'vehicle-1', lat: 41, lng: -105,
        timestamp: '2026-09-29T11:59:00.000Z', organizationId: 'org-1',
      }, actor);
      expect(result.currentPositionUpdated).toBe(true);
      expect(vehicle.currentLocation).toEqual({ lat: 41, lng: -105 });
      expect(transactionTelemetryRepository.findOne).toHaveBeenCalledWith({
        where: { vehicleId: 'vehicle-1', timestamp: expect.objectContaining({ value: new Date('2026-09-29T12:05:00.000Z') }) },
        order: { timestamp: 'DESC' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a driver whose organization differs from the vehicle even if an assignment points at it', async () => {
    const { service, actor, telemetryRepository } = ingestFixture();
    await expect(service.ingestTelemetry({
      metadata: { routeRunId }, vehicleId: 'vehicle-1', lat: 41, lng: -87, organizationId: 'org-1',
    }, { ...actor, organizationId: 'org-2' })).rejects.toBeInstanceOf(NotFoundException);
    expect(telemetryRepository.manager.transaction).not.toHaveBeenCalled();
  });

  it('denies a driver ingesting telemetry for an unassigned vehicle', async () => {
    const service = trackingService(
      repo(),
      repo({
        findOne: vi.fn(async () => ({ id: 'vehicle-2', organizationId: 'org-1' })),
      }),
      repo({
        findOne: vi.fn(async () => ({
          id: 'driver-1',
          organizationId: 'org-1',
          email: 'driver@example.test',
          currentVehicleId: 'vehicle-1',
        })),
      }),
    );

    await expect(
      service.ingestTelemetry(
        {
          vehicleId: 'vehicle-2',
          lat: 41,
          lng: -87,
          organizationId: 'org-1',
        },
        {
          email: 'driver@example.test',
          organizationId: 'org-1',
          roles: ['DRIVER'],
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('denies operator location spoofing unless explicitly enabled', async () => {
    const service = trackingService(
      repo(),
      repo({
        findOne: vi.fn(async () => ({ id: 'vehicle-1', organizationId: 'org-1' })),
      }),
      repo(),
    );

    await expect(
      service.ingestTelemetry(
        {
          metadata: { routeRunId }, vehicleId: 'vehicle-1',
          lat: 41,
          lng: -87,
          organizationId: 'org-1',
        },
        {
          email: 'dispatcher@example.test',
          organizationId: 'org-1',
          roles: ['DISPATCHER'],
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('TrackingService vehicle history', () => {
  const historyQuery = (rows: Array<Record<string, unknown>>) => ({
    select: vi.fn().mockReturnThis(),
    addSelect: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    getRawMany: vi.fn(async () => rows),
  });

  it('scopes vehicle access, bounds the range, and returns recent points chronologically', async () => {
    const query = historyQuery([
      {
        vehicleId: 'vehicle-1',
        latitude: '39.8',
        longitude: '-104.9',
        speed: '30',
        heading: '90',
        timestamp: '2026-08-04T12:05:00.000Z',
      },
      {
        vehicleId: 'vehicle-1',
        latitude: '39.7',
        longitude: '-105',
        speed: null,
        heading: null,
        timestamp: '2026-08-04T12:00:00.000Z',
      },
    ]);
    const vehicleRepository = repo({
      findOne: vi.fn(async () => ({ id: 'vehicle-1', organizationId: 'org-1' })),
    });
    const service = trackingService(
      repo({ createQueryBuilder: vi.fn(() => query) }),
      vehicleRepository,
      repo(),
    );

    const history = await service.getVehicleLocationHistory(
      'vehicle-1',
      999,
      'org-1',
    );

    expect(vehicleRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'vehicle-1', organizationId: 'org-1' },
      withDeleted: false,
    });
    expect(query.andWhere).toHaveBeenCalledWith(
      "telemetry.timestamp >= NOW() - (:hours * INTERVAL '1 hour')",
      { hours: 168 },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      "telemetry.timestamp <= NOW() + (:futureSkewMinutes * INTERVAL '1 minute')",
      { futureSkewMinutes: 5 },
    );
    expect(query.limit).toHaveBeenCalledWith(1000);
    expect(history.map((point) => point.timestamp)).toEqual([
      '2026-08-04T12:00:00.000Z',
      '2026-08-04T12:05:00.000Z',
    ]);
  });

  it('does not query telemetry when the scoped vehicle is unavailable', async () => {
    const telemetryRepository = repo({ createQueryBuilder: vi.fn() });
    const service = trackingService(
      telemetryRepository,
      repo({ findOne: vi.fn(async () => null) }),
      repo(),
    );

    await expect(
      service.getVehicleLocationHistory('vehicle-foreign', 6, 'org-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(telemetryRepository.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('filters implausible future rows before selecting a vehicle latest fix', async () => {
    const query = {
      innerJoin: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      addSelect: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      getRawMany: vi.fn(async () => []),
    };
    const telemetryRepository = repo({ createQueryBuilder: vi.fn(() => query) });
    const service = trackingService(telemetryRepository, repo(), repo());

    await service.getLatestVehicleLocations();

    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining("inner_telemetry.timestamp <= NOW() + (:futureSkewMinutes * INTERVAL '1 minute')"),
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      "telemetry.timestamp <= NOW() + (:futureSkewMinutes * INTERVAL '1 minute')",
      { futureSkewMinutes: 5 },
    );
  });
});
