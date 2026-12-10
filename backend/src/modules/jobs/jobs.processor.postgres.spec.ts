import { randomUUID } from 'node:crypto';
import { makeCargoConfirmation } from './cargo-confirmation';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Job as BullJob } from 'bull';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('queued route assignment with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_job_queue_atomic';
  let db: DataSource;
  let JobEntity: any;
  let Route: any;
  let JobsProcessor: any;
  let Organization: any;
  let ServiceAccess: any;
  const verifiedRouteData = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    JobEntity = compiled('modules/jobs/entities/job.entity.js').Job;
    Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    JobsProcessor = compiled('modules/jobs/jobs.processor.js').JobsProcessor;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    ServiceAccess = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    const Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    const Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    db = await new DataSource({ type: 'postgres', url, schema,
      entities: [JobEntity, Route, Customer, Vehicle, Organization, ServiceAccess] }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
  });

  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture(organizationId = randomUUID(), existingRoute?: any) {
    if (!await db.getRepository(Organization).findOneBy({ id: organizationId })) {
      await db.getRepository(Organization).save({ id: organizationId, name: 'Synthetic customer', slug: randomUUID() });
    }
    const route = existingRoute || await db.getRepository(Route).save({
      organizationId, jobIds: [], jobCount: 0, routeData: verifiedRouteData,
    });
    const job = await db.getRepository(JobEntity).save({
      organizationId,
      customerName: 'Synthetic queued job',
      routingRequirements: { load: { palletCount: 1, palletLengthIn: 36, palletWidthIn: 32,
        palletHeightIn: 18, palletWeightLb: 70, stackable: false } },
      status: 'unscheduled',
      pickupAddress: '100 Test Street', deliveryAddress: '200 Test Street',
      timeWindowStart: new Date('2030-01-01T10:00:00Z'),
      timeWindowEnd: new Date('2030-01-01T11:00:00Z'),
    });
    const processor = new JobsProcessor(db.getRepository(JobEntity));
    const persisted = await db.getRepository(JobEntity).findOneByOrFail({id:job.id});
    persisted.cargoConfirmation = makeCargoConfirmation(persisted, randomUUID(), 'measured');
    await db.getRepository(JobEntity).save(persisted);
    route.routeData = { ...route.routeData, cargoInputs: { ...route.routeData?.cargoInputs, [job.id]:persisted.cargoConfirmation.fingerprint } };
    route.jobIds = [...route.jobIds,job.id];
    await db.getRepository(Route).save(route);
    const queued = { data: { jobId: job.id } } as BullJob;
    return { job, route, processor, queued };
  }

  it('rolls back the route update if the job update fails', async () => {
    const f = await fixture();
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_queued_job_update() RETURNS trigger AS $$
      BEGIN IF NEW.id = '${f.job.id}' AND NEW.assigned_route_id IS NOT NULL THEN
        RAISE EXCEPTION 'synthetic queued job update failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_queued_job_update BEFORE UPDATE ON "${schema}"."jobs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_queued_job_update()`);
    try {
      await expect(f.processor.handleRouteAssignment(f.queued))
        .rejects.toThrow('synthetic queued job update failure');
      expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ jobIds: [f.job.id], jobCount: 0 });
      expect(await db.getRepository(JobEntity).findOneByOrFail({ id: f.job.id }))
        .toMatchObject({ assignedRouteId: null, status: 'unscheduled' });
    } finally {
      await db.query(`DROP TRIGGER reject_queued_job_update ON "${schema}"."jobs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_queued_job_update()`);
    }
  });

  it('does not choose an arbitrary persisted job for a missing queue job ID', async () => {
    const f = await fixture();
    await expect(f.processor.handleRouteAssignment({ data: {} } as BullJob))
      .rejects.toThrow('Queued job ID is invalid');
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ jobIds: [f.job.id], jobCount: 0 });
    expect(await db.getRepository(JobEntity).findOneByOrFail({ id: f.job.id }))
      .toMatchObject({ assignedRouteId: null, status: 'unscheduled' });
  });

  it('does not assign a queued job after its customer service is suspended', async () => {
    const f = await fixture();
    await db.getRepository(ServiceAccess).save({ organizationId: f.job.organizationId,
      status: 'suspended', version: 1, reason: 'Synthetic manual suspension', changedAt: new Date() });
    await expect(f.processor.handleRouteAssignment(f.queued)).rejects.toThrow('Customer service is unavailable');
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ jobIds: [f.job.id], jobCount: 0 });
    expect(await db.getRepository(JobEntity).findOneByOrFail({ id: f.job.id }))
      .toMatchObject({ assignedRouteId: null, status: 'unscheduled' });
  });

  it('waits for a concurrent suspension and then leaves the queued job unassigned', async () => {
    const f = await fixture();
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.getRepository(Organization).findOne({
        where: { id: f.job.organizationId }, lock: { mode: 'pessimistic_write' },
      });
      let settled = false;
      const assignment = f.processor.handleRouteAssignment(f.queued)
        .finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      await runner.manager.getRepository(ServiceAccess).save({ organizationId: f.job.organizationId,
        status: 'suspended', version: 1, reason: 'Synthetic concurrent suspension', changedAt: new Date() });
      await runner.commitTransaction();
      await expect(assignment).rejects.toThrow('Customer service is unavailable');
      expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
        .toMatchObject({ jobIds: [f.job.id], jobCount: 0 });
      expect(await db.getRepository(JobEntity).findOneByOrFail({ id: f.job.id }))
        .toMatchObject({ assignedRouteId: null, status: 'unscheduled' });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('commits matching route and job state and leaves a retry unchanged', async () => {
    const f = await fixture();
    await expect(f.processor.handleRouteAssignment(f.queued)).resolves.toMatchObject({
      success: true, jobId: f.job.id, routeId: f.route.id,
    });
    const firstRoute = await db.getRepository(Route).findOneByOrFail({ id: f.route.id });
    const firstJob = await db.getRepository(JobEntity).findOneByOrFail({ id: f.job.id });
    expect(firstRoute).toMatchObject({ jobIds: [f.job.id], jobCount: 1 });
    expect(firstJob).toMatchObject({ assignedRouteId: f.route.id, status: 'scheduled' });

    await expect(f.processor.handleRouteAssignment(f.queued)).resolves.toMatchObject({
      success: true, jobId: f.job.id, routeId: f.route.id,
    });
    expect(await db.getRepository(Route).findOneByOrFail({ id: f.route.id }))
      .toMatchObject({ jobIds: [f.job.id], jobCount: 1 });
  });

  it('keeps both job IDs when two queued assignments target the same route', async () => {
    const first = await fixture();
    const second = await fixture(first.job.organizationId, first.route);
    const outcomes = await Promise.all([
      first.processor.handleRouteAssignment(first.queued),
      second.processor.handleRouteAssignment(second.queued),
    ]);
    expect(outcomes.every((outcome) => outcome.success)).toBe(true);
    const persisted = await db.getRepository(Route).findOneByOrFail({ id: first.route.id });
    expect(persisted.jobCount).toBe(2);
    expect(persisted.jobIds.sort()).toEqual([first.job.id, second.job.id].sort());
    for (const job of [first.job, second.job]) {
      expect(await db.getRepository(JobEntity).findOneByOrFail({ id: job.id }))
        .toMatchObject({ assignedRouteId: first.route.id, status: 'scheduled' });
    }
  });
});
