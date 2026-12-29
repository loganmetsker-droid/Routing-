import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Tracking telemetry ordering with PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `trovan6_tracking_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let db: DataSource;
  let Route: any;
  let Vehicle: any;
  let Driver: any;
  let Telemetry: any;
  let Organization: any;
  let Access: any;
  let TrackingService: any;
  let TelemetryAdmissionService: any;
  let entities: any[];

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Telemetry = compiled('modules/tracking/entities/telemetry.entity.js').Telemetry;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    TrackingService = compiled('modules/tracking/tracking.service.js').TrackingService;
    TelemetryAdmissionService = compiled('modules/tracking/telemetry-admission.service.js').TelemetryAdmissionService;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    entities = [Route, Vehicle, Driver, Telemetry, Organization, Access];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
  });

  async function activeRun(driver: { id: string; organizationId: string; currentVehicleId: string }) {
    const route = await db.getRepository(Route).save({
      organizationId: driver.organizationId, driverId: driver.id, vehicleId: driver.currentVehicleId,
      jobIds: [], actualStart: new Date(Date.now() - 3600_000),
      status: 'in_progress', workflowStatus: 'in_progress',
    });
    return { routeRunId: route.id };
  }

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
  });

  it('recovers a current fix past a poisoned future row and retains late history across a fresh connection', async () => {
    const organizationId = (await db.getRepository(Organization).save({
      name: 'Synthetic tracking customer', slug: randomUUID(),
    })).id;
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId, make: 'Synthetic', model: 'Telemetry van', year: 2026,
      licensePlate: `P05-${randomUUID().slice(0, 12)}`,
      currentLocation: { lat: 40, lng: -104 },
    });
    const driver = await db.getRepository(Driver).save({
      organizationId, firstName: 'Synthetic', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01'),
      currentVehicleId: vehicle.id,
    });
    const metadata = await activeRun(driver);
    const now = Date.now();
    const previousAt = new Date(now - 5 * 60_000);
    const acceptedAt = new Date(now - 60_000);
    const lateAt = new Date(now - 3 * 60_000);
    await db.getRepository(Telemetry).save([
      { vehicleId: vehicle.id, location: { lat: 40, lng: -104 }, timestamp: previousAt },
      { vehicleId: vehicle.id, location: { lat: 42, lng: -106 }, timestamp: new Date(now + 24 * 60 * 60_000) },
    ]);
    const tracking = new TrackingService(
      db.getRepository(Telemetry), db.getRepository(Vehicle), db.getRepository(Driver),
    );
    const actor = { email: driver.email, organizationId, roles: ['DRIVER'] };

    const accepted = await tracking.ingestTelemetry({
      metadata: { ...metadata, accuracyMeters: 20.5 }, vehicleId: vehicle.id, lat: 41, lng: -105,
      timestamp: acceptedAt.toISOString(), organizationId,
    }, actor);
    expect(accepted.currentPositionUpdated).toBe(true);
    const late = await tracking.ingestTelemetry({
      metadata, vehicleId: vehicle.id, lat: 39, lng: -103,
      timestamp: lateAt.toISOString(), organizationId,
    }, actor);
    expect(late).toMatchObject({ persisted: true, currentPositionUpdated: false });
    await expect(tracking.ingestTelemetry({
      metadata, vehicleId: vehicle.id, lat: 38, lng: -102,
      timestamp: new Date(Date.now() + 6 * 60_000).toISOString(), organizationId,
    }, actor)).rejects.toThrow(/five minutes/);
    await expect(tracking.ingestTelemetry({
      metadata, vehicleId: vehicle.id, lat: 38, lng: -102, organizationId,
    }, { ...actor, organizationId: randomUUID() })).rejects.toThrow(/Vehicle not found/);

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Vehicle).findOneByOrFail({ id: vehicle.id })).currentLocation)
        .toEqual({ lat: 41, lng: -105 });
      expect(await fresh.getRepository(Telemetry).countBy({ vehicleId: vehicle.id })).toBe(4);
      const freshTracking = new TrackingService(
        fresh.getRepository(Telemetry), fresh.getRepository(Vehicle), fresh.getRepository(Driver),
      );
      const latest = await freshTracking.getLatestVehicleLocations({ organizationId });
      expect(latest).toHaveLength(1);
      expect(latest[0]).toMatchObject({ vehicleId: vehicle.id, latitude: 41, longitude: -105, accuracyMeters: 20.5 });
      const history = await freshTracking.getVehicleLocationHistory(vehicle.id, 1, organizationId);
      expect(history.map((p: any) => p.accuracyMeters)).toEqual([undefined, undefined, 20.5]);
      expect(history.map((point: { timestamp: Date | string }) => new Date(point.timestamp).toISOString()))
        .toEqual([previousAt, lateAt, acceptedAt].map((value) => value.toISOString()));
    } finally {
      await fresh.destroy();
    }
  });

  it('rejects an in-flight location event when suspension wins the organization lock', async () => {
    const organization = await db.getRepository(Organization).save({
      name: 'Synthetic suspended tracker', slug: randomUUID(),
    });
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId: organization.id, make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `OFF-${randomUUID().slice(0, 12)}`,
      currentLocation: { lat: 40, lng: -104 },
    });
    const driver = await db.getRepository(Driver).save({
      organizationId: organization.id, firstName: 'Synthetic', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01'),
      currentVehicleId: vehicle.id,
    });
    const metadata = await activeRun(driver);
    const tracking = new TrackingService(
      db.getRepository(Telemetry), db.getRepository(Vehicle), db.getRepository(Driver),
    );
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: organization.id }, lock: { mode: 'pessimistic_write' },
      });
      const ingest = tracking.ingestTelemetry({
        metadata, vehicleId: vehicle.id, organizationId: organization.id, lat: 41, lng: -105,
      }, { email: driver.email, organizationId: organization.id, roles: ['DRIVER'] });
      expect(await Promise.race([
        ingest.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.manager.getRepository(Access).save({
        organizationId: organization.id, status: 'suspended', version: 1,
      });
      await writer.commitTransaction();
      await expect(ingest).rejects.toThrow('Customer service is unavailable');
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Telemetry).countBy({ vehicleId: vehicle.id })).toBe(0);
      expect((await fresh.getRepository(Vehicle).findOneByOrFail({ id: vehicle.id })).currentLocation)
        .toEqual({ lat: 40, lng: -104 });
    } finally {
      await fresh.destroy();
    }
  });

  it('blocks coordinate reads admitted before suspension once suspension commits', async () => {
    const organization = await db.getRepository(Organization).save({
      name: 'Synthetic location cutoff customer', slug: randomUUID(),
    });
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId: organization.id, make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `CUT-${randomUUID().slice(0, 12)}`,
    });
    await db.getRepository(Telemetry).save({
      vehicleId: vehicle.id, location: { lat: 40, lng: -104 }, timestamp: new Date(),
    });
    const tracking = new TrackingService(
      db.getRepository(Telemetry), db.getRepository(Vehicle), db.getRepository(Driver),
    );
    expect((await tracking.getActiveOverview({ organizationId: organization.id })).vehicles)
      .toEqual([expect.objectContaining({ vehicleId: vehicle.id, latitude: 40, longitude: -104 })]);
    expect(await tracking.getActiveVehicleLocationHistory(vehicle.id, 1, organization.id))
      .toHaveLength(1);

    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: organization.id }, lock: { mode: 'pessimistic_write' },
      });
      await writer.manager.getRepository(Access).save({
        organizationId: organization.id, status: 'suspended', version: 1,
      });
      const overview = tracking.getActiveOverview({ organizationId: organization.id });
      expect(await Promise.race([
        overview.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      await expect(overview).rejects.toThrow('Customer service is unavailable');
      await expect(tracking.getActiveVehicleLocationHistory(vehicle.id, 1, organization.id))
        .rejects.toThrow('Customer service is unavailable');
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  });

  it.each(['complete', 'cancel', 'reassign driver', 'unassign truck'])(
    'denies new and replayed reports when the route changes first: %s', async change => {
      const organizationId = (await db.getRepository(Organization).save({
        name: 'Synthetic GPS race', slug: randomUUID(),
      })).id;
      const vehicle = await db.getRepository(Vehicle).save({
        organizationId, make: 'Synthetic', model: 'Van', year: 2026,
        licensePlate: 'GPS-' + randomUUID().slice(0, 10),
      });
      const driver = await db.getRepository(Driver).save({
        organizationId, firstName: 'Synthetic', lastName: 'Driver',
        email: randomUUID() + '@example.test', phone: '5550100100',
        licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01'), currentVehicleId: vehicle.id,
      });
      const metadata = await activeRun(driver);
      const actor = { email: driver.email, organizationId, roles: ['DRIVER'] };
      const tracking = new TrackingService(db.getRepository(Telemetry), db.getRepository(Vehicle), db.getRepository(Driver));
      const point = { vehicleId: vehicle.id, organizationId, metadata, lat: 40, lng: -104, timestamp: new Date().toISOString() };
      await expect(tracking.ingestTelemetry(point, actor)).resolves.toMatchObject({ persisted: true });
      const writer = db.createQueryRunner();
      await writer.connect();
      await writer.startTransaction();
      try {
        const patch = change === 'complete' ? { status: 'completed', completedAt: new Date() }
          : change === 'cancel' ? { workflowStatus: 'cancelled' }
          : change === 'reassign driver' ? { driverId: randomUUID() } : { vehicleId: null };
        await writer.manager.getRepository(Route).update(metadata.routeRunId, patch);
        const ingest = tracking.ingestTelemetry({ ...point, lat: 41 }, actor);
        expect(await Promise.race([
          ingest.then(() => 'settled', () => 'settled'),
          new Promise(resolve => setTimeout(() => resolve('waiting'), 75)),
        ])).toBe('waiting');
        await writer.commitTransaction();
        await expect(ingest).rejects.toThrow(/active driver route/);
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        await writer.release();
      }
      // A new assignment to the same truck cannot authorize the old report.
      await activeRun(driver);
      await expect(tracking.ingestTelemetry(point, actor)).rejects.toThrow(/active driver route/);
      expect(await db.getRepository(Telemetry).countBy({ vehicleId: vehicle.id })).toBe(1);
      expect((await db.getRepository(Vehicle).findOneByOrFail({ id: vehicle.id })).currentLocation)
        .toEqual({ lat: 40, lng: -104 });
    },
  );

  it('rejects an in-flight GPS point when driver reassignment wins the driver lock', async () => {
    const organization = await db.getRepository(Organization).save({
      name: 'Synthetic reassignment tracker', slug: randomUUID(),
    });
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId: organization.id, make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `RACE-${randomUUID().slice(0, 12)}`,
      currentLocation: { lat: 40, lng: -104 },
    });
    const driver = await db.getRepository(Driver).save({
      organizationId: organization.id, firstName: 'Synthetic', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01'),
      currentVehicleId: vehicle.id,
    });
    const metadata = await activeRun(driver);
    const tracking = new TrackingService(
      db.getRepository(Telemetry), db.getRepository(Vehicle), db.getRepository(Driver),
    );
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await writer.manager.getRepository(Driver).update(
        { id: driver.id, organizationId: organization.id }, { currentVehicleId: null },
      );
      const ingest = tracking.ingestTelemetry({
        metadata, vehicleId: vehicle.id, organizationId: organization.id, lat: 41, lng: -105,
      }, { email: driver.email, organizationId: organization.id, roles: ['DRIVER'] });
      expect(await Promise.race([
        ingest.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
      ])).toBe('waiting');
      await writer.commitTransaction();
      await expect(ingest).rejects.toThrow('Driver is not assigned to this vehicle');
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Telemetry).countBy({ vehicleId: vehicle.id })).toBe(0);
      expect((await fresh.getRepository(Vehicle).findOneByOrFail({ id: vehicle.id })).currentLocation)
        .toEqual({ lat: 40, lng: -104 });
    } finally {
      await fresh.destroy();
    }
  });

  it('deduplicates concurrent copies of a GPS fix while retaining a different late offline fix', async () => {
    const organization = await db.getRepository(Organization).save({
      name: 'Synthetic replay customer', slug: randomUUID(),
    });
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId: organization.id, make: 'Synthetic', model: 'Replay van', year: 2026,
      licensePlate: `DUP-${randomUUID().slice(0, 12)}`,
      currentLocation: { lat: 40, lng: -104 },
    });
    const driver = await db.getRepository(Driver).save({
      organizationId: organization.id, firstName: 'Synthetic', lastName: 'Replay',
      email: `${randomUUID()}@example.test`, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01'),
      currentVehicleId: vehicle.id,
    });
    const metadata = await activeRun(driver);
    const tracking = new TrackingService(
      db.getRepository(Telemetry), db.getRepository(Vehicle), db.getRepository(Driver),
    );
    const actor = { email: driver.email, organizationId: organization.id, roles: ['DRIVER'] };
    const point = {
      metadata, vehicleId: vehicle.id, organizationId: organization.id, lat: 41, lng: -105,
      timestamp: new Date(Date.now() - 60_000).toISOString(),
    };
    const results = await Promise.all(Array.from({ length: 3 }, () => tracking.ingestTelemetry(point, actor)));
    expect(results.filter((result) => result.persisted)).toHaveLength(1);
    expect(results.filter((result) => result.duplicate)).toHaveLength(2);
    const late = await tracking.ingestTelemetry({
      ...point, lat: 39, lng: -103, timestamp: new Date(Date.now() - 180_000).toISOString(),
    }, actor);
    expect(late).toMatchObject({ persisted: true, currentPositionUpdated: false });

    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Telemetry).countBy({ vehicleId: vehicle.id })).toBe(2);
      expect((await fresh.getRepository(Vehicle).findOneByOrFail({ id: vehicle.id })).currentLocation)
        .toEqual({ lat: 41, lng: -105 });
    } finally {
      await fresh.destroy();
    }
  });

  it.skipIf(!process.env.TROVAN6_TEST_REDIS_URL)('bounds distinct telemetry writes across two backend instances', async () => {
    const redisUrl = process.env.TROVAN6_TEST_REDIS_URL!;
    if (!['127.0.0.1', 'localhost'].includes(new URL(redisUrl).hostname)) {
      throw new Error('Use a disposable loopback Redis only');
    }
    const organization = await db.getRepository(Organization).save({
      name: 'Synthetic bounded telemetry customer', slug: randomUUID(),
    });
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId: organization.id, make: 'Synthetic', model: 'Bounded van', year: 2026,
      licensePlate: `CAP-${randomUUID().slice(0, 12)}`,
      currentLocation: { lat: 40, lng: -104 },
    });
    const driver = await db.getRepository(Driver).save({
      organizationId: organization.id, firstName: 'Synthetic', lastName: 'Bounded',
      email: `${randomUUID()}@example.test`, phone: '5550100100',
      licenseNumber: randomUUID(), licenseExpiryDate: new Date('2030-01-01'),
      currentVehicleId: vehicle.id,
    });
    const metadata = await activeRun(driver);
    const actor = { userId: randomUUID(), email: driver.email, organizationId: organization.id, roles: ['DRIVER'] };
    const admissionA = new TelemetryAdmissionService({ redisUrl, production: true });
    const admissionB = new TelemetryAdmissionService({ redisUrl, production: true });
    const services = [admissionA, admissionB].map((admission) => new TrackingService(
      db.getRepository(Telemetry), db.getRepository(Vehicle), db.getRepository(Driver), admission,
    ));
    try {
      const baseline = Date.now() - 60_000;
      const outcomes = await Promise.allSettled(Array.from({ length: 20 }, (_, index) =>
        services[index % 2].ingestTelemetry({
          vehicleId: vehicle.id, organizationId: organization.id, metadata,
          lat: 40 + index / 1000, lng: -104,
          timestamp: new Date(baseline + index * 1000).toISOString(),
        }, actor)));
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(4);
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(16);
      const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
      try {
        expect(await fresh.getRepository(Telemetry).countBy({ vehicleId: vehicle.id })).toBe(4);
      } finally {
        await fresh.destroy();
      }
    } finally {
      admissionA.onModuleDestroy();
      admissionB.onModuleDestroy();
    }
  });
});
