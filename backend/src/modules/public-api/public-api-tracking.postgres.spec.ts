import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('API-key route tracking with real PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_api_tracking';
  let db: DataSource;
  let Route: any;
  let Vehicle: any;
  let Driver: any;
  let Telemetry: any;
  let Organization: any;
  let Access: any;
  let PublicApiController: any;

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Telemetry = compiled('modules/tracking/entities/telemetry.entity.js').Telemetry;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    PublicApiController = compiled('modules/public-api/public-api.controller.js').PublicApiController;
    db = new DataSource({ type: 'postgres', url, schema,
      entities: [Route, Vehicle, Driver, Telemetry, Organization, Access] });
    await db.initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await db.synchronize();
  });

  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  function controller() {
    return new PublicApiController(
      {} as any, {} as any, db.getRepository(Driver), db.getRepository(Vehicle),
      db.getRepository(Route), {} as any, {} as any, {} as any, db.getRepository(Telemetry),
    );
  }

  async function organization() {
    const row = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    return row.id as string;
  }

  function actor(organizationId: string, scopes = ['route-runs:read']) {
    return { apiKey: { organizationId, scopes } };
  }

  it('returns only fresh active-journey telemetry without a vehicle current-location relation', async () => {
    const organizationId = await organization();
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId, make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `TEST-${randomUUID().slice(0, 8)}`,
      currentLocation: { lat: 61.321, lng: -17.654 },
    });
    const startedAt = new Date(Date.now() - 10 * 60_000);
    const route = await db.getRepository(Route).save({
      organizationId, vehicleId: vehicle.id, jobIds: [],
      status: 'in_progress', workflowStatus: 'in_progress', actualStart: startedAt,
    });
    const telemetry = db.getRepository(Telemetry);
    await telemetry.save({ vehicleId: vehicle.id, location: { lat: 39.1, lng: -104.1 },
      timestamp: new Date(startedAt.getTime() - 10_000) });
    await telemetry.save({ vehicleId: vehicle.id, location: { lat: 39.15, lng: -104.15 },
      timestamp: new Date(Date.now() - 6 * 60_000) });
    await telemetry.save({ vehicleId: vehicle.id, location: { lat: 39.2, lng: -104.2 },
      timestamp: new Date(Date.now() + 60_000) });

    const api = controller();
    expect((await api.routeRunTracking(actor(organizationId), route.id)).latestTelemetry).toBeNull();
    const current = await telemetry.save({ vehicleId: vehicle.id,
      location: { lat: 39.3, lng: -104.3 }, timestamp: new Date(Date.now() - 1_000) });
    const live = await api.routeRunTracking(actor(organizationId), route.id);
    expect(live.latestTelemetry?.id).toBe(current.id);
    expect(live.latestTelemetry?.vehicle).toBeUndefined();
    expect(JSON.stringify(live)).not.toContain('61.321');
    await db.getRepository(Route).update(route.id, {
      actualStart: new Date(current.timestamp.getTime() + 1),
    });
    expect((await api.routeRunTracking(actor(organizationId), route.id)).latestTelemetry).toBeNull();
    await expect(api.routeRunTracking(actor(organizationId, []), route.id))
      .rejects.toThrow('missing required scope');
    await expect(api.routeRunTracking(actor(randomUUID()), route.id)).rejects.toThrow();

    await db.getRepository(Route).update(route.id, {
      status: 'completed', workflowStatus: 'completed', completedAt: new Date(),
    });
    await telemetry.save({ vehicleId: vehicle.id, location: { lat: 40.1, lng: -105.1 },
      timestamp: new Date() });
    const complete = await api.routeRunTracking(actor(organizationId), route.id);
    expect(complete.routeRun.status).toBe('completed');
    expect(complete.latestTelemetry).toBeNull();
  });

  it('hides a later journey when an older route is incorrectly still active', async () => {
    const organizationId = await organization();
    const vehicle = await db.getRepository(Vehicle).save({
      organizationId, make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `TEST-${randomUUID().slice(0, 8)}`,
    });
    const old = await db.getRepository(Route).save({
      organizationId, vehicleId: vehicle.id, jobIds: [], status: 'in_progress',
      workflowStatus: 'in_progress', actualStart: new Date(Date.now() - 120_000),
    });
    const current = await db.getRepository(Route).save({
      organizationId, vehicleId: vehicle.id, jobIds: [], status: 'in_progress',
      workflowStatus: 'in_progress', actualStart: new Date(Date.now() - 30_000),
    });
    const point = await db.getRepository(Telemetry).save({ vehicleId: vehicle.id,
      location: { lat: 40.1, lng: -105.1 }, timestamp: new Date(Date.now() - 1_000) });
    expect((await controller().routeRunTracking(actor(organizationId), old.id)).latestTelemetry).toBeNull();
    expect((await controller().routeRunTracking(actor(organizationId), current.id)).latestTelemetry?.id)
      .toBe(point.id);
    await db.getRepository(Route).update(current.id, {
      status: 'completed', workflowStatus: 'completed', completedAt: new Date(),
    });
    expect((await controller().routeRunTracking(actor(organizationId), old.id)).latestTelemetry).toBeNull();
  });

  it('denies already-admitted API-key location reads after suspension commits', async () => {
    const organizationId = await organization();
    const otherOrganizationId = await organization();
    const vehicle = await db.getRepository(Vehicle).save({ organizationId,
      make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `TEST-${randomUUID().slice(0, 8)}`,
      currentLocation: { lat: 39.7, lng: -104.9 } });
    await db.getRepository(Vehicle).save({ organizationId: otherOrganizationId,
      make: 'Other tenant', model: 'Van', year: 2026,
      licensePlate: `TEST-${randomUUID().slice(0, 8)}`,
      currentLocation: { lat: 41.9, lng: -87.6 } });
    const driver = await db.getRepository(Driver).save({ organizationId,
      firstName: 'Synthetic', lastName: 'Driver', email: `${randomUUID()}@example.test`,
      phone: '555-0100', licenseNumber: randomUUID(), licenseExpiryDate: '2030-01-01',
      currentLocation: { lat: 39.8, lng: -104.8 } });
    await db.getRepository(Driver).save({ organizationId: otherOrganizationId,
      firstName: 'Other', lastName: 'Tenant', email: `${randomUUID()}@example.test`,
      phone: '555-0101', licenseNumber: randomUUID(), licenseExpiryDate: '2030-01-01',
      currentLocation: { lat: 41.8, lng: -87.7 } });
    const route = await db.getRepository(Route).save({ organizationId, vehicleId: vehicle.id,
      jobIds: [], status: 'in_progress', workflowStatus: 'in_progress',
      actualStart: new Date(Date.now() - 60_000) });
    const point = await db.getRepository(Telemetry).save({ vehicleId: vehicle.id,
      location: { lat: 39.9, lng: -104.7 }, timestamp: new Date(Date.now() - 1_000) });
    const api = controller();
    const admittedTracking = actor(organizationId);
    const admittedVehicles = actor(organizationId, ['vehicles:read']);
    const admittedDrivers = actor(organizationId, ['drivers:read']);
    expect((await api.routeRunTracking(admittedTracking, route.id)).latestTelemetry?.id).toBe(point.id);
    expect((await api.listVehicles(admittedVehicles)).vehicles.map((row: any) => row.id)).toEqual([vehicle.id]);
    expect((await api.listDrivers(admittedDrivers)).drivers.map((row: any) => row.id)).toEqual([driver.id]);
    await expect(api.listVehicles(actor(organizationId, []))).rejects.toThrow('missing required scope');
    await expect(api.listDrivers(actor(organizationId, []))).rejects.toThrow('missing required scope');

    // The guard has already admitted these key contexts; suspension may commit
    // before the controller executes its location-bearing queries.
    await db.getRepository(Access).save({ organizationId, status: 'suspended', version: 1,
      reason: 'Synthetic operator suspension' });
    await expect(api.routeRunTracking(admittedTracking, route.id)).rejects.toThrow('unavailable');
    await expect(api.listVehicles(admittedVehicles)).rejects.toThrow('unavailable');
    await expect(api.listDrivers(admittedDrivers)).rejects.toThrow('unavailable');
  });

  it('waits for a concurrent suspension before returning an admitted tracking read', async () => {
    const organizationId = await organization();
    const vehicle = await db.getRepository(Vehicle).save({ organizationId,
      make: 'Synthetic', model: 'Van', year: 2026,
      licensePlate: `TEST-${randomUUID().slice(0, 8)}` });
    const route = await db.getRepository(Route).save({ organizationId, vehicleId: vehicle.id,
      jobIds: [], status: 'in_progress', workflowStatus: 'in_progress',
      actualStart: new Date(Date.now() - 60_000) });
    await db.getRepository(Telemetry).save({ vehicleId: vehicle.id,
      location: { lat: 39.9, lng: -104.7 }, timestamp: new Date(Date.now() - 1_000) });
    const admitted = actor(organizationId);
    const api = controller();
    const writer = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    let committed = false;
    let pending: Promise<any> | undefined;
    try {
      await writer.manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      pending = api.routeRunTracking(admitted, route.id);
      pending.catch(() => undefined);
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const [state] = await db.query(`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0
          AND query ILIKE '%organizations%'
        ) AS blocked`);
        if (state.blocked) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
      await writer.manager.getRepository(Access).save({ organizationId, status: 'suspended', version: 1,
        reason: 'Synthetic operator suspension' });
      await writer.commitTransaction();
      committed = true;
      await expect(pending).rejects.toThrow('unavailable');
    } finally {
      if (!committed) await writer.rollbackTransaction();
      await writer.release();
      await pending?.catch(() => undefined);
    }
  });
});
