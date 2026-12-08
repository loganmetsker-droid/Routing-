import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Driver vehicle references with real PostgreSQL and HTTP', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_driver_vehicle_reads';
  const secret = 'synthetic-driver-vehicle-test-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  let db: DataSource; let app: INestApplication; let Driver: any; let Vehicle: any; let Shift: any;
  let Session: any; let User: any; let Membership: any; let DriversService: any; let entities: any[];
  const service = (connection = db) => new DriversService(
    connection.getRepository(Driver), connection.getRepository(Shift), connection.getRepository(Vehicle),
  );

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
    Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    DriversService = compiled('modules/drivers/drivers.service.js').DriversService;
    const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    entities = [Driver, Vehicle, Shift, Session, User, Membership, Access];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_driver_vehicle_reads');
    await db.synchronize();
    const DriversController = compiled('modules/drivers/drivers.controller.js').DriversController;
    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const RolesGuard = compiled('common/guards/roles.guard.js').RolesGuard;
    const config = { get: (key: string, fallback?: unknown) => key === 'JWT_SECRET' ? secret : fallback };
    const module = await Test.createTestingModule({ controllers: [DriversController], providers: [
      { provide: DriversService, useValue: service() },
      { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
      { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
      { provide: APP_GUARD, useFactory: (reflector: Reflector) => new RolesGuard(reflector), inject: [Reflector] },
    ] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  async function fixture() {
    const own = { organizationId: randomUUID() }; const foreign = { organizationId: randomUUID() };
    const vehicle = (organizationId: string, model: string) => db.getRepository(Vehicle).save({
      organizationId, make: 'Synthetic', model, year: 2026, licensePlate: randomUUID().slice(0, 18),
      currentLocation: { lat: 1, lng: 2 },
    });
    const first = await vehicle(own.organizationId, 'Owned first');
    const second = await vehicle(own.organizationId, 'Owned replacement');
    const other = await vehicle(foreign.organizationId, 'FOREIGN PRIVATE VEHICLE');
    const driver = await service().create({ firstName: 'Synthetic', lastName: 'Driver',
      email: `${randomUUID()}@example.test`, phone: '5550100100', licenseNumber: randomUUID(),
      currentVehicleId: first.id }, own);
    return { own, foreign, first, second, other, driver };
  }

  async function identity(organizationId: string, role = 'DISPATCHER') {
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', isActive: true });
    await db.getRepository(Membership).save({ userId: user.id, organizationId, role, roles: [role] });
    return { user, organizationId, role };
  }
  async function session(principal: Awaited<ReturnType<typeof identity>>) {
    const saved = await db.getRepository(Session).save({ userId: principal.user.id,
      email: principal.user.email, organizationId: principal.organizationId, roles: [principal.role] });
    return signer.sign({ sub: principal.user.id, email: principal.user.email,
      organizationId: principal.organizationId, roles: [principal.role], sid: saved.id }, { expiresIn: '1h' });
  }

  it.each(['all', 'detail', 'status', 'employment'])('%s read omits a foreign nested vehicle without hiding the owned driver', async (mode) => {
    const f = await fixture();
    await db.getRepository(Driver).update(f.driver.id, { currentVehicleId: f.other.id });
    const instance = service();
    const rows = mode === 'all' ? await instance.findAll(f.own)
      : mode === 'detail' ? [await instance.findOne(f.driver.id, f.own)]
      : mode === 'status' ? await instance.findByStatus('off_duty', f.own)
      : await instance.findByEmploymentStatus('active', f.own);
    expect(rows.map((row: any) => row.id)).toEqual([f.driver.id]);
    expect(rows[0].currentVehicle).toBeNull();
    expect(JSON.stringify(rows)).not.toContain('FOREIGN PRIVATE VEHICLE');
    expect(await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id }))
      .toMatchObject({ currentVehicleId: f.other.id });
  });

  it('preserves an owned nested vehicle and a driver without any assignment', async () => {
    const f = await fixture();
    expect((await service().findOne(f.driver.id, f.own)).currentVehicle.id).toBe(f.first.id);
    await db.getRepository(Driver).update(f.driver.id, { currentVehicleId: null });
    expect((await service().findOne(f.driver.id, f.own)).currentVehicle).toBeNull();
    expect((await service().findAll(f.own))).toHaveLength(1);
  });

  it('rejects a foreign effective alias even if currentVehicleId is owned, without partial writes', async () => {
    const f = await fixture();
    await expect(service().update(f.driver.id, { currentVehicleId: f.second.id,
      assignedVehicleId: f.other.id, notes: 'MUST NOT PERSIST' }, f.own)).rejects.toThrow('not found');
    const saved = await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id });
    expect(saved.currentVehicleId).toBe(f.first.id);
    expect(saved.metadata?.notes).toBeUndefined();
  });

  it.each(['missing', 'deleted'])('rejects a %s effective alias without saving unrelated fields', async (kind) => {
    const f = await fixture();
    if (kind === 'deleted') await db.getRepository(Vehicle).softDelete(f.second.id);
    await expect(service().update(f.driver.id, { currentVehicleId: f.first.id,
      assignedVehicleId: kind === 'missing' ? randomUUID() : f.second.id,
      notes: 'MUST NOT PERSIST' }, f.own)).rejects.toThrow('not found');
    const saved = await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id });
    expect(saved.currentVehicleId).toBe(f.first.id);
    expect(saved.metadata?.notes).toBeUndefined();
  });

  it.each(['currentVehicleId', 'assignedVehicleId'])('persists %s reassignment despite an already-loaded vehicle relation', async (field) => {
    const f = await fixture();
    const result = await service().update(f.driver.id, { [field]: f.second.id }, f.own);
    expect(result.currentVehicleId).toBe(f.second.id);
    expect(result.currentVehicle?.id).toBe(f.second.id);
    expect((await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id })).currentVehicleId).toBe(f.second.id);
  });

  it('uses the existing effective alias precedence when the ignored currentVehicleId is foreign', async () => {
    const f = await fixture();
    await service().update(f.driver.id, { currentVehicleId: f.other.id, assignedVehicleId: f.second.id }, f.own);
    expect((await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id })).currentVehicleId).toBe(f.second.id);
  });

  it('clears an explicit null alias and retains an omitted assignment', async () => {
    const f = await fixture();
    await service().update(f.driver.id, { notes: 'Retained vehicle' }, f.own);
    expect((await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id })).currentVehicleId).toBe(f.first.id);
    await service().update(f.driver.id, { currentVehicleId: f.other.id, assignedVehicleId: null }, f.own);
    expect((await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id })).currentVehicleId).toBeNull();
  });

  it.each(['currentVehicleId', 'assignedVehicleId'])('preserves explicit clearing through %s without a stale nested relation', async (field) => {
    const f = await fixture();
    const result = await service().update(f.driver.id, { [field]: null }, f.own);
    expect(result.currentVehicleId).toBeNull();
    expect(result.currentVehicle == null).toBe(true);
    expect((await service().findOne(f.driver.id, f.own)).currentVehicle).toBeNull();
    expect((await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id })).currentVehicleId).toBeNull();
  });

  it('does not repair or disclose a legacy foreign link when saving unrelated fields', async () => {
    const f = await fixture();
    await db.getRepository(Driver).update(f.driver.id, { currentVehicleId: f.other.id });
    const result = await service().update(f.driver.id, { notes: 'Own driver notes' }, f.own);
    expect(result.currentVehicle == null).toBe(true);
    const saved = await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id });
    expect(saved.currentVehicleId).toBe(f.other.id);
    expect(saved.metadata.notes).toBe('Own driver notes');
  });

  it('persists an authenticated HTTP reassignment and reads it with a fresh session and DB connection', async () => {
    const f = await fixture(); const principal = await identity(f.own.organizationId);
    const firstToken = await session(principal);
    await request(app.getHttpServer()).patch(`/api/drivers/${f.driver.id}`).auth(firstToken, { type: 'bearer' })
      .send({ assignedVehicleId: f.second.id, notes: 'Fresh-session receipt' }).expect(200);
    const nextToken = await session(principal);
    expect(nextToken).not.toBe(firstToken);
    const response = await request(app.getHttpServer()).get(`/api/drivers/${f.driver.id}`)
      .auth(nextToken, { type: 'bearer' }).expect(200);
    expect(response.body.driver).toMatchObject({ currentVehicleId: f.second.id,
      currentVehicle: { id: f.second.id }, metadata: { notes: 'Fresh-session receipt' } });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect((await fresh.getRepository(Driver).findOneByOrFail({ id: f.driver.id })).currentVehicleId).toBe(f.second.id);
    } finally { await fresh.destroy(); }
  });

  it('HTTP rejects conflicting foreign assignment, foreign drivers and viewer writes', async () => {
    const f = await fixture();
    const own = await session(await identity(f.own.organizationId));
    await request(app.getHttpServer()).patch(`/api/drivers/${f.driver.id}`).auth(own, { type: 'bearer' })
      .send({ currentVehicleId: f.second.id, assignedVehicleId: f.other.id, notes: 'MUST NOT PERSIST' }).expect(400);
    const foreign = await session(await identity(f.foreign.organizationId));
    await request(app.getHttpServer()).get(`/api/drivers/${f.driver.id}`).auth(foreign, { type: 'bearer' }).expect(404);
    await request(app.getHttpServer()).patch(`/api/drivers/${f.driver.id}`).auth(foreign, { type: 'bearer' })
      .send({ assignedVehicleId: f.other.id }).expect(404);
    const viewer = await session(await identity(f.own.organizationId, 'VIEWER'));
    await request(app.getHttpServer()).patch(`/api/drivers/${f.driver.id}`).auth(viewer, { type: 'bearer' })
      .send({ assignedVehicleId: f.second.id }).expect(403);
    expect((await db.getRepository(Driver).findOneByOrFail({ id: f.driver.id })).currentVehicleId).toBe(f.first.id);
  });

  it('HTTP driver reads omit private nested data while retaining the unresolved legacy reference', async () => {
    const f = await fixture();
    await db.getRepository(Driver).update(f.driver.id, { currentVehicleId: f.other.id });
    const token = await session(await identity(f.own.organizationId));
    for (const path of ['/api/drivers', '/api/drivers?status=off_duty', '/api/drivers?employmentStatus=active', `/api/drivers/${f.driver.id}`]) {
      const response = await request(app.getHttpServer()).get(path).auth(token, { type: 'bearer' }).expect(200);
      const driver = response.body.driver ?? response.body.drivers[0];
      expect(driver).toMatchObject({ id: f.driver.id, currentVehicleId: f.other.id, currentVehicle: null });
      expect(JSON.stringify(response.body)).not.toContain('FOREIGN PRIVATE VEHICLE');
      expect(JSON.stringify(response.body)).not.toContain(f.foreign.organizationId);
    }
  });
});
