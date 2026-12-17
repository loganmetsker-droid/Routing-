import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Job reference ownership with real PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  let database: DataSource;
  let Job: any;
  let Customer: any;
  let Route: any;
  let Organization: any;
  let ServiceAccess: any;
  let JobsService: any;
  let entities: any[];
  const schema = 'trovan6_job_references';

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    ServiceAccess = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    const Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    JobsService = compiled('modules/jobs/jobs.service.js').JobsService;
    entities = [Job, Customer, Route, Vehicle, Organization, ServiceAccess];
    database = new DataSource({ type: 'postgres', url, schema, entities, synchronize: false });
    await database.initialize();
    await database.query('CREATE SCHEMA IF NOT EXISTS trovan6_job_references');
    await database.synchronize();
  });

  afterAll(async () => { if (database?.isInitialized) await database.destroy(); });

  function service(connection: DataSource) {
    return new JobsService(connection.getRepository(Job), connection.getRepository(Customer));
  }

  async function fixture() {
    const own = { userId: randomUUID(), organizationId: randomUUID() };
    const foreign = { userId: randomUUID(), organizationId: randomUUID() };
    await database.getRepository(Organization).save([
      { id: own.organizationId, name: 'Synthetic own organization', slug: randomUUID() },
      { id: foreign.organizationId, name: 'Synthetic foreign organization', slug: randomUUID() },
    ]);
    const createCustomer = (organizationId: string) => database.getRepository(Customer).save({
      name: 'Synthetic reference audit', organizationId,
    });
    const createRoute = (organizationId: string) => database.getRepository(Route).save({
      organizationId, jobIds: [],
    });
    const [ownCustomer, foreignCustomer, ownRoute, foreignRoute] = await Promise.all([
      createCustomer(own.organizationId), createCustomer(foreign.organizationId),
      createRoute(own.organizationId), createRoute(foreign.organizationId),
    ]);
    const job = await service(database).create({
      customerId: ownCustomer.id,
      customerName: 'Synthetic job reference audit',
      pickupAddress: '100 Test Street', deliveryAddress: '200 Test Street',
      timeWindowStart: '2026-09-21T14:00:00.000Z',
      timeWindowEnd: '2026-09-21T15:00:00.000Z',
    }, own);
    return { own, foreign, ownCustomer, foreignCustomer, ownRoute, foreignRoute, job };
  }

  for (const field of ['customerId', 'assignedRouteId'] as const) {
    for (const targetKind of ['foreign', 'missing', 'deleted'] as const) {
      it(`denies ${targetKind} ${field} and persists no partial update`, async () => {
        const f = await fixture();
        const entity = field === 'customerId' ? Customer : Route;
        const ownTarget = field === 'customerId' ? f.ownCustomer : f.ownRoute;
        const foreignTarget = field === 'customerId' ? f.foreignCustomer : f.foreignRoute;
        if (targetKind === 'deleted') await database.getRepository(entity).softDelete(ownTarget.id);
        const targetId = targetKind === 'foreign' ? foreignTarget.id
          : targetKind === 'deleted' ? ownTarget.id : randomUUID();
        await expect(service(database).update(f.job.id, {
          [field]: targetId, notes: 'MUST NOT PERSIST', status: 'assigned',
          expectedRevision: f.job.revision,
        }, f.own)).rejects.toThrow('unavailable to this organization');
        const fresh = new DataSource({ type: 'postgres', url, schema, entities });
        await fresh.initialize();
        try {
          const persisted = await service(fresh).findOne(f.job.id, f.own);
          expect(persisted.status).toBe('pending');
          expect(persisted.notes).toBeNull();
          expect(persisted.customerId).toBe(f.ownCustomer.id);
          expect(persisted.assignedRouteId).toBeNull();
          await expect(service(fresh).findOne(f.job.id, f.foreign)).rejects.toThrow('not found');
        } finally { await fresh.destroy(); }
      });
    }
  }

  it('persists a same-tenant customer reference but requires planning to attach a route', async () => {
    const f = await fixture();
    const replacement = await database.getRepository(Customer).save({
      name: 'Synthetic replacement customer', organizationId: f.own.organizationId,
    });
    await service(database).update(f.job.id, {
      customerId: replacement.id,
      notes: 'Confirmed on fresh connection',
      expectedRevision: f.job.revision,
    }, f.own);
    await expect(service(database).update(f.job.id, {
      assignedRouteId: f.ownRoute.id, notes: 'MUST NOT PERSIST',
    }, f.own)).rejects.toThrow('planning or dispatch');
    const fresh = new DataSource({ type: 'postgres', url, schema, entities });
    await fresh.initialize();
    try {
      await expect(service(fresh).findOne(f.job.id, f.own)).resolves.toMatchObject({
        customerId: replacement.id, assignedRouteId: null,
        organizationId: f.own.organizationId, notes: 'Confirmed on fresh connection',
      });
      await expect(service(fresh).update(f.job.id, { notes: 'foreign write' }, f.foreign))
        .rejects.toThrow('not found');
      await expect(service(fresh).findOne(f.job.id, f.own)).resolves.toMatchObject({
        notes: 'Confirmed on fresh connection',
      });
    } finally { await fresh.destroy(); }
  });

  it('keeps routed work open when generic update or lifecycle completion is attempted', async () => {
    const f = await fixture();
    await database.getRepository(Route).update(f.ownRoute.id, { jobIds: [f.job.id] });
    await database.getRepository(Job).update(f.job.id, {
      status: 'in_progress', assignedRouteId: f.ownRoute.id,
    });
    const anotherRoute = await database.getRepository(Route).save({
      organizationId: f.own.organizationId, jobIds: [],
    });
    const jobs = service(database);
    await expect(jobs.update(f.job.id, {
      status: 'completed', notes: 'MUST NOT PERSIST',
    }, f.own)).rejects.toThrow('stop/proof workflow');
    await expect(jobs.update(f.job.id, {
      completedAt: '2026-09-21T16:00:00.000Z',
    }, f.own)).rejects.toThrow('stop/proof workflow');
    await expect(jobs.updateLifecycle(f.job.id, {
      status: 'completed',
    }, f.own)).rejects.toThrow('stop/proof workflow');
    await expect(jobs.update(f.job.id, {
      assignedRouteId: anotherRoute.id,
    }, f.own)).rejects.toThrow('planning or dispatch');
    await expect(jobs.update(f.job.id, {
      assignedRouteId: null,
    } as any, f.own)).rejects.toThrow('planning or dispatch');

    const fresh = new DataSource({ type: 'postgres', url, schema, entities });
    await fresh.initialize();
    try {
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: f.job.id }))
        .toMatchObject({ status: 'in_progress', assignedRouteId: f.ownRoute.id,
          completedAt: null, notes: null });
      expect((await fresh.getRepository(Route).findOneByOrFail({ id: f.ownRoute.id })).jobIds)
        .toEqual([f.job.id]);
    } finally { await fresh.destroy(); }
  });

  it('does not expose a pre-existing foreign job linked to an owned customer', async () => {
    const f = await fixture();
    await database.getRepository(Job).update({ id: f.job.id }, {
      routingRequirements: { site: { accessCode: 'synthetic-legacy-code', accessCodeEncrypted: { ciphertext: 'synthetic-envelope' } } },
    });
    // Simulate a legacy corrupt link without using the now-protected update API.
    const corrupt = await database.getRepository(Job).save({
      customerId: f.ownCustomer.id, organizationId: f.foreign.organizationId,
      customerName: 'Foreign private customer', pickupAddress: 'Private pickup',
      deliveryAddress: 'Private delivery',
      timeWindowStart: new Date('2026-09-21T14:00:00Z'),
      timeWindowEnd: new Date('2026-09-21T15:00:00Z'),
    });
    const CustomersService = compiled('modules/customers/customers.service.js').CustomersService;
    const fresh = new DataSource({ type: 'postgres', url, schema, entities });
    await fresh.initialize();
    try {
      const customers = new CustomersService(fresh.getRepository(Customer));
      const detail = await customers.findOne(f.ownCustomer.id, f.own);
      expect(detail.jobs.map((job: any) => job.id)).toEqual([f.job.id]);
      expect(JSON.stringify(detail)).not.toContain('Foreign private customer');
      expect(detail.jobs[0].routingRequirements.site).toEqual({ accessCodeConfigured: true });
      expect((await fresh.getRepository(Job).findOneByOrFail({ id: f.job.id })).routingRequirements.site.accessCode)
        .toBe('synthetic-legacy-code');
      await expect(customers.findOne(f.ownCustomer.id, f.foreign)).rejects.toThrow('not found');
      const emptyCustomer = await fresh.getRepository(Customer).save({
        name: 'Empty synthetic customer', organizationId: f.own.organizationId,
      });
      expect((await customers.findOne(emptyCustomer.id, f.own)).jobs).toEqual([]);
      // Read-side protection must not silently delete or alter existing data.
      expect(await fresh.getRepository(Job).findOneByOrFail({ id: corrupt.id }))
        .toMatchObject({ organizationId: f.foreign.organizationId, customerId: f.ownCustomer.id });
    } finally { await fresh.destroy(); }
  });
});
