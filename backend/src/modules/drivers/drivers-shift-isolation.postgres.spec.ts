import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Driver shift relation ownership with PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_driver_shift_reads';
  let db: DataSource; let Driver: any; let Vehicle: any; let Shift: any;
  let DriversService: any; let ShiftsService: any; let entities: any[];

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    DriversService = compiled('modules/drivers/drivers.service.js').DriversService;
    ShiftsService = compiled('modules/shifts/shifts.service.js').ShiftsService;
    entities = [Driver, Vehicle, Shift];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_driver_shift_reads');
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  const service = (connection = db) => new DriversService(
    connection.getRepository(Driver), connection.getRepository(Shift), connection.getRepository(Vehicle),
  );
  const shifts = () => new ShiftsService(db.getRepository(Shift), db.getRepository(Driver), db.getRepository(Vehicle));

  async function fixture(withValid = true) {
    const own = { organizationId: randomUUID() }; const foreign = { organizationId: randomUUID() };
    const driver = await service().create({ firstName: 'Synthetic', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550100100', licenseNumber: randomUUID(),
    }, own);
    const vehicle = (organizationId: string) => db.getRepository(Vehicle).save({
      organizationId, make: 'Synthetic', model: 'Audit', year: 2026,
      licensePlate: randomUUID().slice(0, 18), currentLocation: { lat: 1, lng: 2 },
    });
    const ownVehicle = await vehicle(own.organizationId); const foreignVehicle = await vehicle(foreign.organizationId);
    const createShift = (vehicleId: string | null, day: string) => db.getRepository(Shift).save({
      driverId: driver.id, vehicleId, shiftDate: day, scheduledStart: `${day}T12:00:00Z`,
      scheduledEnd: `${day}T18:00:00Z`, status: 'in_progress',
    });
    // Deliberately persist an inconsistent legacy link, not through the validated write API.
    const bad = await createShift(foreignVehicle.id, '2026-09-23');
    const valid = withValid ? await createShift(ownVehicle.id, '2026-09-22') : null;
    const noVehicle = withValid ? await createShift(null, '2026-09-21') : null;
    return { own, foreign, driver, ownVehicle, foreignVehicle, bad, valid, noVehicle };
  }

  it('history agrees with the main Shifts boundary and never returns a foreign vehicle', async () => {
    const f = await fixture();
    const expected = [f.valid.id, f.noVehicle.id];
    expect((await shifts().findAll(f.own)).map((row: any) => row.id).sort()).toEqual([...expected].sort());
    const rows = await service().getDriverShifts(f.driver.id, f.own);
    expect(rows.map((row: any) => row.id)).toEqual(expected);
    expect(rows[0].vehicle.id).toBe(f.ownVehicle.id);
    expect(rows[1].vehicle).toBeNull();
    expect(JSON.stringify(rows)).not.toContain(f.foreignVehicle.id);
  });

  it('filters before the recent-history limit, so a foreign row cannot occupy the result', async () => {
    const f = await fixture();
    const rows = await service().getRecentShifts(f.driver.id, 1, f.own);
    expect(rows.map((row: any) => row.id)).toEqual([f.valid.id]);
    expect(rows[0].vehicle.organizationId).toBe(f.own.organizationId);
  });

  it('returns no current shift when the only candidate has a foreign vehicle', async () => {
    const f = await fixture(false);
    expect(await service().getCurrentShift(f.driver.id, f.own)).toBeNull();
    await expect(shifts().findOne(f.bad.id, f.own)).rejects.toThrow('not found');
  });

  it('retains a legitimate current shift and one with no vehicle', async () => {
    const f = await fixture(false);
    const valid = await db.getRepository(Shift).save({ driverId: f.driver.id, vehicleId: f.ownVehicle.id,
      shiftDate: '2026-09-21', scheduledStart: '2026-09-21T12:00:00Z',
      scheduledEnd: '2026-09-21T18:00:00Z', status: 'in_progress' });
    expect((await service().getCurrentShift(f.driver.id, f.own))?.id).toBe(valid.id);
    await db.getRepository(Shift).update(valid.id, { vehicleId: null });
    expect((await service().getCurrentShift(f.driver.id, f.own))?.id).toBe(valid.id);
  });

  it('denies foreign and missing driver scope for all three read methods', async () => {
    const f = await fixture();
    for (const call of [
      (actor: any) => service().getDriverShifts(f.driver.id, actor),
      (actor: any) => service().getRecentShifts(f.driver.id, 1, actor),
      (actor: any) => service().getCurrentShift(f.driver.id, actor),
    ]) {
      await expect(call(f.foreign)).rejects.toThrow('not found');
      await expect(call(undefined)).rejects.toThrow('Organization scope required');
    }
  });

  it('does not mix another same-organization driver into the selected history', async () => {
    const f = await fixture();
    const otherDriver = await service().create({ firstName: 'Other', lastName: 'Synthetic',
      email: `${randomUUID()}@example.test`, phone: '5550100101', licenseNumber: randomUUID() }, f.own);
    await db.getRepository(Shift).save({ driverId: otherDriver.id, vehicleId: null,
      shiftDate: '2026-09-24', scheduledStart: '2026-09-24T12:00:00Z',
      scheduledEnd: '2026-09-24T18:00:00Z', status: 'in_progress' });
    expect((await service().getDriverShifts(f.driver.id, f.own)).map((row: any) => row.id))
      .toEqual([f.valid.id, f.noVehicle.id]);
    expect((await service().getRecentShifts(f.driver.id, 1, f.own))[0].id).toBe(f.valid.id);
    expect((await service().getCurrentShift(f.driver.id, f.own)).driverId).toBe(f.driver.id);
  });

  it('excludes deleted vehicle relations and denies a deleted parent driver', async () => {
    const f = await fixture();
    await db.getRepository(Vehicle).softDelete(f.ownVehicle.id);
    expect((await service().getDriverShifts(f.driver.id, f.own)).map((row: any) => row.id))
      .toEqual([f.noVehicle.id]);
    expect((await service().getRecentShifts(f.driver.id, 1, f.own))[0].id).toBe(f.noVehicle.id);
    expect((await service().getCurrentShift(f.driver.id, f.own)).id).toBe(f.noVehicle.id);
    await db.getRepository(Driver).softDelete(f.driver.id);
    await expect(service().getDriverShifts(f.driver.id, f.own)).rejects.toThrow('not found');
    await expect(service().getRecentShifts(f.driver.id, 1, f.own)).rejects.toThrow('not found');
    await expect(service().getCurrentShift(f.driver.id, f.own)).rejects.toThrow('not found');
  });

  it('does not rewrite legacy references and preserves legitimate reads on a fresh connection', async () => {
    const f = await fixture();
    await service().getDriverShifts(f.driver.id, f.own);
    await service().getRecentShifts(f.driver.id, 1, f.own);
    await service().getCurrentShift(f.driver.id, f.own);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Shift).findOneByOrFail({ id: f.bad.id })).toMatchObject({
        vehicleId: f.foreignVehicle.id, driverId: f.driver.id,
      });
      expect((await service(fresh).getDriverShifts(f.driver.id, f.own)).map((row: any) => row.id))
        .toEqual([f.valid.id, f.noVehicle.id]);
    } finally { await fresh.destroy(); }
  });
});
