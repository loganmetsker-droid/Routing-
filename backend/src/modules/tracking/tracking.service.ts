import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { Route, RouteStatus, RouteWorkflowStatus } from '../dispatch/entities/route.entity';
import { EntityManager, In, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import { Telemetry } from './entities/telemetry.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { assertOrganizationServiceActive } from '../organizations/service-access';
import { latestPlausibleTelemetryTimestamp, TELEMETRY_FUTURE_SKEW_MS } from './tracking.constants';
import { TelemetryAdmissionService } from './telemetry-admission.service';

export type TrackingActorContext = {
  userId?: string;
  email?: string;
  organizationId?: string;
  role?: string;
  roles?: string[];
};

export interface VehicleLocation {
  vehicleId: string;
  latitude: number;
  longitude: number;
  speed?: number;
  heading?: number;
  timestamp: string;
  accuracyMeters?: number;
  vehicleInfo?: {
    licensePlate: string;
    make: string;
    model: string;
    status: string;
    vehicleType?: string;
  };
}

export const TRACKING_HISTORY_POINT_LIMIT = 1000;
export const boundTrackingHistoryHours = (hours: number) =>
  Math.max(1, Math.min(24 * 7, Math.floor(hours) || 24));

export interface TrackingOverview {
  organizationId?: string;
  generatedAt: string;
  vehicles: VehicleLocation[];
  summary: {
    activeVehicles: number;
    staleVehicles: number;
    totalVehiclesInOrganization: number;
    newestRecord?: Date;
    oldestRecord?: Date;
  };
}

export interface TrackingReadiness {
  ready: boolean;
  checkedAt: string;
  organizationId?: string;
  summary: {
    telemetryRecords: number;
    vehiclesTracked: number;
    activeVehicles: number;
    latestTelemetryAt?: Date;
  };
}

export interface TelemetryIngestInput {
  vehicleId: string;
  lat: number;
  lng: number;
  speed?: number;
  heading?: number;
  odometer?: number;
  fuelLevel?: number;
  engineTemp?: number;
  timestamp?: string;
  metadata?: Record<string, unknown>;
  organizationId?: string;
}

function reportedAccuracy(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? { accuracyMeters: value } : {};
}

@Injectable()
export class TrackingService {
  private readonly logger = new Logger(TrackingService.name);

  constructor(
    @InjectRepository(Telemetry)
    private readonly telemetryRepository: Repository<Telemetry>,
    @InjectRepository(Vehicle)
    private readonly vehicleRepository: Repository<Vehicle>,
    @InjectRepository(Driver)
    private readonly driverRepository: Repository<Driver>,
    private readonly telemetryAdmission: TelemetryAdmissionService = new TelemetryAdmissionService(),
  ) {}

  private mapLocationRow(row: any): VehicleLocation {
    return {
      vehicleId: row.vehicleId,
      latitude: parseFloat(row.latitude),
      longitude: parseFloat(row.longitude),
      speed: row.speed !== null && row.speed !== undefined ? parseFloat(row.speed) : undefined,
      heading:
        row.heading !== null && row.heading !== undefined
          ? parseFloat(row.heading)
          : undefined,
      timestamp: row.timestamp,
      ...reportedAccuracy(row.accuracyMeters),
      vehicleInfo: {
        licensePlate: row.licensePlate,
        make: row.make,
        model: row.model,
        status: row.status,
        vehicleType: row.vehicleType,
      },
    };
  }

  private async findVehicleForOrganization(vehicleId: string, organizationId?: string) {
    const vehicle = await this.vehicleRepository.findOne({
      where: organizationId ? { id: vehicleId, organizationId } : { id: vehicleId },
      withDeleted: false,
    });

    if (!vehicle) {
      throw new NotFoundException(`Vehicle not found: ${vehicleId}`);
    }

    if (
      organizationId &&
      vehicle.organizationId &&
      vehicle.organizationId !== organizationId
    ) {
      throw new NotFoundException(`Vehicle not found: ${vehicleId}`);
    }

    return vehicle;
  }

  private actorRoles(actor?: TrackingActorContext) {
    const roles = Array.isArray(actor?.roles) ? actor?.roles : actor?.role ? [actor.role] : [];
    return roles.map((role) => String(role).trim().toUpperCase());
  }

  private async assertTelemetryIngestAllowed(
    vehicle: Vehicle,
    actor?: TrackingActorContext,
    manager?: EntityManager,
  ) {
    const roles = this.actorRoles(actor);
    const isDriver = roles.includes('DRIVER');
    const operatorOverrideAllowed =
      String(process.env.ALLOW_OPERATOR_LOCATION_INGEST || 'false') === 'true';
    const isOperator = roles.some((role) =>
      ['OWNER', 'ADMIN', 'DISPATCHER'].includes(role),
    );

    if (!isDriver && isOperator && operatorOverrideAllowed) {
      return;
    }

    if (!isDriver || !actor?.email || !actor.organizationId) {
      throw new ForbiddenException('Driver assignment is required to ingest location');
    }

    const driver = await (manager?.getRepository(Driver) ?? this.driverRepository).findOne({
      where: {
        email: actor.email,
        organizationId: actor.organizationId,
      },
      ...(manager ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });

    if (!driver?.id || driver.currentVehicleId !== vehicle.id) {
      throw new ForbiddenException('Driver is not assigned to this vehicle');
    }
    return driver.id;
  }

  private withActiveLocationRead<T>(organizationId: string, read: () => Promise<T>): Promise<T> {
    if (!organizationId) {
      throw new ForbiddenException('Organization scope required');
    }
    return this.telemetryRepository.manager.transaction(async (manager) => {
      // Hold the same organization row that suspension takes for writing until
      // all coordinates have been read. Guard admission alone is not atomic.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!organization) {
        throw new ForbiddenException('Organization service unavailable');
      }
      await assertOrganizationServiceActive(manager, organizationId);
      return read();
    });
  }

  getActiveOverview(options: { organizationId: string; freshnessMinutes?: number }) {
    return this.withActiveLocationRead(options.organizationId, () => this.getOverview(options));
  }

  getActiveVehicleLocationHistory(vehicleId: string, hours: number, organizationId: string) {
    return this.withActiveLocationRead(organizationId,
      () => this.getVehicleLocationHistory(vehicleId, hours, organizationId));
  }

  /**
   * Get latest location for all vehicles
   */
  async getLatestVehicleLocations(options?: {
    organizationId?: string;
    freshnessMinutes?: number;
  }): Promise<VehicleLocation[]> {
    const freshnessMinutes = Math.max(1, Math.min(24 * 60, options?.freshnessMinutes ?? 60));
    const telemetryTablePath = (this.telemetryRepository.metadata?.tablePath || 'telemetry')
      .split('.')
      .map((part) => `"${part.replaceAll('"', '""')}"`)
      .join('.');
    this.logger.debug(
      `Fetching latest vehicle locations from telemetry (org=${options?.organizationId ?? 'all'}, freshnessMinutes=${freshnessMinutes})`,
    );

    const query = this.telemetryRepository
      .createQueryBuilder('telemetry')
      .innerJoin(Vehicle, 'vehicle', 'vehicle.id = telemetry.vehicle_id')
      .select('telemetry.vehicle_id', 'vehicleId')
      .addSelect("(telemetry.location->>'lat')::float", 'latitude')
      .addSelect("(telemetry.location->>'lng')::float", 'longitude')
      .addSelect('telemetry.speed', 'speed')
      .addSelect('telemetry.heading', 'heading')
      .addSelect("telemetry.metadata->'accuracyMeters'", 'accuracyMeters')
      .addSelect('telemetry.timestamp', 'timestamp')
      .addSelect('vehicle.license_plate', 'licensePlate')
      .addSelect('vehicle.make', 'make')
      .addSelect('vehicle.model', 'model')
      .addSelect('vehicle.status', 'status')
      .addSelect('vehicle.vehicle_type', 'vehicleType')
      .where('vehicle.deleted_at IS NULL')
      .andWhere(
        `telemetry.id IN (
          SELECT DISTINCT ON (inner_telemetry.vehicle_id) inner_telemetry.id
          FROM ${telemetryTablePath} inner_telemetry
          WHERE inner_telemetry.timestamp <= NOW() + (:futureSkewMinutes * INTERVAL '1 minute')
          ORDER BY inner_telemetry.vehicle_id, inner_telemetry.timestamp DESC
        )`,
      )
      .andWhere('telemetry.timestamp <= NOW() + (:futureSkewMinutes * INTERVAL \'1 minute\')', {
        futureSkewMinutes: TELEMETRY_FUTURE_SKEW_MS / 60_000,
      })
      .andWhere('telemetry.timestamp >= NOW() - (:freshnessMinutes * INTERVAL \'1 minute\')', {
        freshnessMinutes,
      })
      .orderBy('telemetry.timestamp', 'DESC');

    if (options?.organizationId) {
      query.andWhere('vehicle.organization_id = :organizationId', {
        organizationId: options.organizationId,
      });
    }

    const results = await query.getRawMany();
    return results.map((row: any) => this.mapLocationRow(row));
  }

  /**
   * Get location history for a specific vehicle
   */
  async getVehicleLocationHistory(
    vehicleId: string,
    hours: number = 24,
    organizationId?: string,
  ): Promise<VehicleLocation[]> {
    const boundedHours = boundTrackingHistoryHours(hours);
    await this.findVehicleForOrganization(vehicleId, organizationId);

    const results = await this.telemetryRepository
      .createQueryBuilder('telemetry')
      .select('telemetry.vehicle_id', 'vehicleId')
      .addSelect("(telemetry.location->>'lat')::float", 'latitude')
      .addSelect("(telemetry.location->>'lng')::float", 'longitude')
      .addSelect('telemetry.speed', 'speed')
      .addSelect('telemetry.heading', 'heading')
      .addSelect("telemetry.metadata->'accuracyMeters'", 'accuracyMeters')
      .addSelect('telemetry.timestamp', 'timestamp')
      .where('telemetry.vehicle_id = :vehicleId', { vehicleId })
      .andWhere('telemetry.timestamp >= NOW() - (:hours * INTERVAL \'1 hour\')', {
        hours: boundedHours,
      })
      .andWhere('telemetry.timestamp <= NOW() + (:futureSkewMinutes * INTERVAL \'1 minute\')', {
        futureSkewMinutes: TELEMETRY_FUTURE_SKEW_MS / 60_000,
      })
      .orderBy('telemetry.timestamp', 'DESC')
      .limit(TRACKING_HISTORY_POINT_LIMIT)
      .getRawMany();

    return results.map((row: any) => ({
      vehicleId: row.vehicleId,
      latitude: parseFloat(row.latitude),
      longitude: parseFloat(row.longitude),
      speed: row.speed !== null && row.speed !== undefined ? parseFloat(row.speed) : undefined,
      heading:
        row.heading !== null && row.heading !== undefined
          ? parseFloat(row.heading)
          : undefined,
      timestamp: row.timestamp,
      ...reportedAccuracy(row.accuracyMeters),
    })).reverse();
  }

  async getOverview(options?: {
    organizationId?: string;
    freshnessMinutes?: number;
  }): Promise<TrackingOverview> {
    const [vehicles, stats, totalVehiclesInOrganization] = await Promise.all([
      this.getLatestVehicleLocations(options),
      this.getStatistics(options?.organizationId),
      this.vehicleRepository.count({
        where: options?.organizationId ? { organizationId: options.organizationId } : {},
      }),
    ]);

    return {
      organizationId: options?.organizationId,
      generatedAt: new Date().toISOString(),
      vehicles,
      summary: {
        activeVehicles: vehicles.length,
        staleVehicles: Math.max(totalVehiclesInOrganization - vehicles.length, 0),
        totalVehiclesInOrganization,
        newestRecord: stats.newestRecord,
        oldestRecord: stats.oldestRecord,
      },
    };
  }

  /**
   * Get telemetry statistics
   */
  async getStatistics(organizationId?: string) {
    const baseQuery = this.telemetryRepository
      .createQueryBuilder('telemetry')
      .innerJoin(Vehicle, 'vehicle', 'vehicle.id = telemetry.vehicle_id')
      .where('vehicle.deleted_at IS NULL');

    if (organizationId) {
      baseQuery.andWhere('vehicle.organization_id = :organizationId', { organizationId });
    }

    const [totalRecords, vehicleCount, oldestRecord, newestRecord] = await Promise.all([
      baseQuery.clone().getCount(),
      baseQuery
        .clone()
        .select('COUNT(DISTINCT telemetry.vehicle_id)', 'count')
        .getRawOne(),
      baseQuery
        .clone()
        .select('telemetry.timestamp', 'timestamp')
        .orderBy('telemetry.timestamp', 'ASC')
        .limit(1)
        .getRawOne(),
      baseQuery
        .clone()
        .select('telemetry.timestamp', 'timestamp')
        .andWhere('telemetry.timestamp <= NOW() + (:futureSkewMinutes * INTERVAL \'1 minute\')', {
          futureSkewMinutes: TELEMETRY_FUTURE_SKEW_MS / 60_000,
        })
        .orderBy('telemetry.timestamp', 'DESC')
        .limit(1)
        .getRawOne(),
    ]);

    return {
      totalRecords,
      vehiclesTracked: parseInt(vehicleCount?.count || '0'),
      oldestRecord: oldestRecord?.timestamp ? new Date(oldestRecord.timestamp) : undefined,
      newestRecord: newestRecord?.timestamp ? new Date(newestRecord.timestamp) : undefined,
    };
  }

  async getReadiness(organizationId?: string): Promise<TrackingReadiness> {
    const [overview, stats] = await Promise.all([
      this.getOverview({ organizationId }),
      this.getStatistics(organizationId),
    ]);

    return {
      ready: true,
      checkedAt: new Date().toISOString(),
      organizationId,
      summary: {
        telemetryRecords: stats.totalRecords,
        vehiclesTracked: stats.vehiclesTracked,
        activeVehicles: overview.summary.activeVehicles,
        latestTelemetryAt: stats.newestRecord,
      },
    };
  }

  async ingestTelemetry(input: TelemetryIngestInput, actor?: TrackingActorContext) {
    if (!input.vehicleId) {
      throw new BadRequestException('vehicleId is required');
    }
    if (typeof input.lat !== 'number' || !Number.isFinite(input.lat) || input.lat < -90 || input.lat > 90) {
      throw new BadRequestException('lat must be between -90 and 90');
    }
    if (typeof input.lng !== 'number' || !Number.isFinite(input.lng) || input.lng < -180 || input.lng > 180) {
      throw new BadRequestException('lng must be between -180 and 180');
    }
    if (actor?.organizationId && input.organizationId && actor.organizationId !== input.organizationId) {
      throw new NotFoundException(`Vehicle not found: ${input.vehicleId}`);
    }
    const accuracy = input.metadata?.accuracyMeters;
    if (accuracy != null && !('accuracyMeters' in reportedAccuracy(accuracy))) {
      throw new BadRequestException('accuracyMeters must be a finite non-negative number');
    }
    const timestamp = input.timestamp ? new Date(input.timestamp) : new Date();

    if (Number.isNaN(timestamp.getTime())) {
      throw new BadRequestException('timestamp must be a valid ISO-8601 date');
    }
    if (timestamp.getTime() > Date.now() + TELEMETRY_FUTURE_SKEW_MS) {
      throw new BadRequestException('timestamp cannot be more than five minutes in the future');
    }

    // Both the socket and REST paths share this actor-wide gate before any
    // vehicle lookup or write transaction. A vehicle ID chosen by a caller
    // cannot create a fresh rate-limit bucket.
    await this.telemetryAdmission.admit(
      actor?.organizationId || input.organizationId,
      actor?.userId || actor?.email,
    );

    const vehicle = await this.findVehicleForOrganization(
      input.vehicleId,
      input.organizationId,
    );
    if (actor?.organizationId && vehicle.organizationId !== actor.organizationId) {
      throw new NotFoundException(`Vehicle not found: ${input.vehicleId}`);
    }
    const driverId = await this.assertTelemetryIngestAllowed(vehicle, actor);
    const telemetry = this.telemetryRepository.create({
      vehicleId: vehicle.id,
      location: { lat: input.lat, lng: input.lng },
      speed: typeof input.speed === 'number' ? input.speed : null,
      heading: typeof input.heading === 'number' ? input.heading : null,
      odometer: typeof input.odometer === 'number' ? input.odometer : null,
      fuelLevel: typeof input.fuelLevel === 'number' ? input.fuelLevel : null,
      engineTemp: typeof input.engineTemp === 'number' ? input.engineTemp : null,
      timestamp,
      metadata: input.metadata ?? null,
    });

    return this.telemetryRepository.manager.transaction(async (manager) => {
      // Serialize the write with manual service suspension. Authorization at the
      // socket boundary may have happened before the suspension committed.
      const organization = vehicle.organizationId && await manager.getRepository(Organization).findOne({
        where: { id: vehicle.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!organization) {
        throw new NotFoundException(`Vehicle not found: ${input.vehicleId}`);
      }
      await assertOrganizationServiceActive(manager, organization.id);
      // Lock in dispatch order: org, route, then mutable vehicle/driver.
      // A profile truck can outlive its assignment. Never infer a new run from it.
      if (driverId !== undefined) {
        const id = input.metadata?.routeRunId;
        if (typeof id !== 'string' || !isUUID(id)) {
          throw new ForbiddenException('An active driver route is required');
        }
        const route = await manager.getRepository(Route).findOne({
          select: { id: true },
          where: {
            id, organizationId: organization.id, vehicleId: vehicle.id, driverId,
            status: RouteStatus.IN_PROGRESS, completedAt: IsNull(),
            workflowStatus: In([RouteWorkflowStatus.IN_PROGRESS, RouteWorkflowStatus.REROUTING, RouteWorkflowStatus.DEGRADED]),
            actualStart: LessThanOrEqual(timestamp),
          },
          lock: { mode: 'pessimistic_read' },
        });
        if (!route) throw new ForbiddenException('An active driver route is required');
      }
      const transactionVehicleRepository = manager.getRepository(Vehicle);
      const transactionTelemetryRepository = manager.getRepository(Telemetry);
      const lockedVehicle = await transactionVehicleRepository.findOne({
        where: { id: vehicle.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedVehicle ||
        (input.organizationId && lockedVehicle.organizationId !== input.organizationId) ||
        (actor?.organizationId && lockedVehicle.organizationId !== actor.organizationId)) {
        throw new NotFoundException(`Vehicle not found: ${input.vehicleId}`);
      }
      // The assignment is mutable. Check it under a row lock in the same
      // transaction that commits the GPS point, so reassignment cannot race it.
      const lockedDriverId = await this.assertTelemetryIngestAllowed(lockedVehicle, actor, manager);
      if (lockedDriverId !== driverId) throw new ForbiddenException('Driver assignment changed');

      // The vehicle row lock serializes concurrent reports from multiple
      // sockets/replicas, so two copies of the same fix cannot both insert.
      const duplicate = await transactionTelemetryRepository.findOne({
        where: {
          vehicleId: lockedVehicle.id,
          timestamp,
          location: { lat: input.lat, lng: input.lng },
        },
      });
      if (duplicate) {
        return {
          vehicleId: lockedVehicle.id,
          organizationId: lockedVehicle.organizationId,
          location: { lat: input.lat, lng: input.lng },
          speed: input.speed,
          heading: input.heading,
          ...reportedAccuracy(duplicate.metadata?.accuracyMeters),
          timestamp: duplicate.timestamp.toISOString(),
          persisted: false,
          duplicate: true,
          currentPositionUpdated: false,
        };
      }

      const latest = await transactionTelemetryRepository.findOne({
        where: {
          vehicleId: lockedVehicle.id,
          timestamp: LessThanOrEqual(latestPlausibleTelemetryTimestamp()),
        },
        order: { timestamp: 'DESC' },
      });
      const savedTelemetry = await transactionTelemetryRepository.save(telemetry);
      const currentPositionUpdated = !latest || timestamp.getTime() >= new Date(latest.timestamp).getTime();

      if (currentPositionUpdated) {
        await transactionVehicleRepository.update(lockedVehicle.id, {
          currentLocation: { lat: input.lat, lng: input.lng } as any,
          ...(typeof input.odometer === 'number'
            ? { currentOdometerKm: input.odometer }
            : {}),
        });
      }

      return {
        vehicleId: lockedVehicle.id,
        organizationId: lockedVehicle.organizationId,
        location: {
          lat: input.lat,
          lng: input.lng,
        },
        speed: input.speed,
        heading: input.heading,
        ...reportedAccuracy(accuracy),
        timestamp: savedTelemetry.timestamp.toISOString(),
        persisted: true,
        currentPositionUpdated,
      };
    });
  }
}
