import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Job mutation service-off boundary with PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_job_create_off';
  let db: DataSource;
  let entities: any[];
  let Job: any;
  let Customer: any;
  let Organization: any;
  let ServiceAccess: any;
  let JobsService: any;

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Job = compiled('modules/jobs/entities/job.entity.js').Job;
    Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    ServiceAccess = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    JobsService = compiled('modules/jobs/jobs.service.js').JobsService;
    const Route = compiled('modules/dispatch/entities/route.entity.js').Route;
    const Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
    entities = [Job, Customer, Organization, ServiceAccess, Route, Vehicle,compiled('common/audit/audit-log.entity.js').AuditLog];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
  });

  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture() {
    const organizationId = randomUUID();
    await db.getRepository(Organization).save({
      id: organizationId, name: 'Synthetic customer', slug: randomUUID(),
    });
    const actor = { userId: randomUUID(), organizationId };
    const queue = { add: vi.fn(async () => undefined), getJob: vi.fn(async () => null) };
    const platform = { dispatchWebhookEvent: vi.fn(async () => undefined) };
    const service = new JobsService(db.getRepository(Job), db.getRepository(Customer), queue, platform);
    const draft = {
      customerName: 'Synthetic service-off job',
      pickupAddress: '100 Test Street',
      deliveryAddress: '200 Test Street',
      timeWindowStart: '2030-01-01T10:00:00.000Z',
      timeWindowEnd: '2030-01-01T11:00:00.000Z',
    };
    return { organizationId, actor, queue, platform, service, draft };
  }

  async function freshJobs(organizationId: string) {
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      return await fresh.getRepository(Job).find({ where: { organizationId } });
    } finally {
      await fresh.destroy();
    }
  }

  it('rejects suspended create/import without a persisted job or outbound effect', async () => {
    const f = await fixture();
    await db.getRepository(ServiceAccess).save({ organizationId: f.organizationId,
      status: 'suspended', version: 1, reason: 'Synthetic manual suspension', changedAt: new Date() });

    await expect(f.service.create(f.draft, f.actor)).rejects.toThrow('Customer service is unavailable');
    await expect(f.service.importJobs([f.draft], f.actor)).rejects.toThrow('Customer service is unavailable');
    expect(await freshJobs(f.organizationId)).toHaveLength(0);
    expect(f.queue.add).not.toHaveBeenCalled();
    expect(f.platform.dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it('waits for suspension to commit before deciding whether creation can persist', async () => {
    const f = await fixture();
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.getRepository(Organization).findOne({
        where: { id: f.organizationId }, lock: { mode: 'pessimistic_write' },
      });
      let settled = false;
      const creation = f.service.create(f.draft, f.actor).finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      await runner.manager.getRepository(ServiceAccess).save({ organizationId: f.organizationId,
        status: 'suspended', version: 1, reason: 'Synthetic concurrent suspension', changedAt: new Date() });
      await runner.commitTransaction();

      await expect(creation).rejects.toThrow('Customer service is unavailable');
      expect(await freshJobs(f.organizationId)).toHaveLength(0);
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.platform.dispatchWebhookEvent).not.toHaveBeenCalled();
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('persists active creation and retains its tenant scope on a fresh connection', async () => {
    const f = await fixture();
    const created = await f.service.create(f.draft, f.actor);
    expect(created.organizationId).toBe(f.organizationId);
    expect(await freshJobs(f.organizationId)).toMatchObject([{ id: created.id,
      customerName: f.draft.customerName, organizationId: f.organizationId }]);
    expect(f.queue.add).toHaveBeenCalledTimes(1);
    expect(f.platform.dispatchWebhookEvent).toHaveBeenCalledTimes(1);
  });

  for (const operation of ['update', 'routing-update', 'remove', 'billing', 'lifecycle', 'clone'] as const) {
    it(`rejects suspended ${operation} without changing the job or sending outbound effects`, async () => {
      const f = await fixture();
      const job = await f.service.create(f.draft, f.actor);
      f.platform.dispatchWebhookEvent.mockClear();
      await db.getRepository(ServiceAccess).save({ organizationId: f.organizationId,
        status: 'suspended', version: 1, reason: 'Synthetic manual suspension', changedAt: new Date() });
      const mutation = () => {
        switch (operation) {
          case 'update': return f.service.update(job.id, { notes: 'Must not persist' }, f.actor);
          case 'routing-update': return f.service.update(job.id, {
            deliveryAddress: '300 Test Street', expectedRevision: job.revision,
          }, f.actor);
          case 'remove': return f.service.remove(job.id, f.actor);
          case 'billing': return f.service.updateBilling(job.id, { billingStatus: 'paid', billingAmount: 99 }, f.actor);
          case 'lifecycle': return f.service.updateLifecycle(job.id, { status: 'in_progress' }, f.actor);
          case 'clone': return f.service.cloneJob(job.id, f.actor);
        }
      };
      await expect(mutation()).rejects.toThrow('Customer service is unavailable');
      const after = await freshJobs(f.organizationId);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: job.id, notes: job.notes, status: job.status,
        billingStatus: job.billingStatus, billingAmount: job.billingAmount });
      expect(f.platform.dispatchWebhookEvent).not.toHaveBeenCalled();
      expect(f.queue.getJob).not.toHaveBeenCalled();
    });
  }

  for (const operation of ['update', 'routing-update', 'remove', 'billing', 'lifecycle', 'clone'] as const) {
    it(`preserves active ${operation} behavior with fresh-session readback`, async () => {
      const f = await fixture();
      const job = await f.service.create(f.draft, f.actor);
      if (operation === 'lifecycle') {
        await f.service.confirmCargo(job.id,{source:'measured',expectedRevision:job.revision,
          load:{palletCount:1,palletLengthIn:40,palletWidthIn:36,palletHeightIn:24,palletWeightLb:370,stackable:false}},
          {...f.actor,roles:['DISPATCHER']});
      }
      const result = await (async () => {
        switch (operation) {
          case 'update': return f.service.update(job.id, { notes: 'Approved note' }, f.actor);
          case 'routing-update': return f.service.update(job.id, {
            deliveryAddress: '300 Test Street', expectedRevision: job.revision,
          }, f.actor);
          case 'remove': return f.service.remove(job.id, f.actor);
          case 'billing': return f.service.updateBilling(job.id, { billingStatus: 'paid', billingAmount: 99 }, f.actor);
          case 'lifecycle': return f.service.updateLifecycle(job.id, { status: 'in_progress' }, f.actor);
          case 'clone': return f.service.cloneJob(job.id, f.actor);
        }
      })();
      const after = await freshJobs(f.organizationId);
      if (operation === 'remove') {
        expect(after).toHaveLength(0);
        expect(f.queue.getJob).toHaveBeenCalledWith(job.id);
      } else if (operation === 'clone') {
        expect(after).toHaveLength(2);
        expect(result.id).not.toBe(job.id);
        expect(after.find((item: any) => item.id === result.id)).toMatchObject({
          organizationId: f.organizationId, status: 'unscheduled', customerName: f.draft.customerName,
        });
      } else {
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({ id: job.id, organizationId: f.organizationId });
        if (operation === 'update') expect(after[0].notes).toBe('Approved note');
        if (operation === 'routing-update') expect(after[0].deliveryAddress).toBe('300 Test Street');
        if (operation === 'billing') {
          expect(after[0].billingStatus).toBe('paid');
          expect(Number(after[0].billingAmount)).toBe(99);
        }
        if (operation === 'lifecycle') expect(after[0].status).toBe('in_progress');
      }
    });
  }

  it('waits for an in-flight suspension before cloning a job', async () => {
    const f = await fixture();
    const job = await f.service.create(f.draft, f.actor);
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.getRepository(Organization).findOne({
        where: { id: f.organizationId }, lock: { mode: 'pessimistic_write' },
      });
      await runner.manager.getRepository(ServiceAccess).save({ organizationId: f.organizationId,
        status: 'suspended', version: 1, reason: 'Synthetic concurrent suspension', changedAt: new Date() });
      let settled = false;
      const cloning = f.service.cloneJob(job.id, f.actor).finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      await runner.commitTransaction();
      await expect(cloning).rejects.toThrow('Customer service is unavailable');
      expect(await freshJobs(f.organizationId)).toMatchObject([{ id: job.id }]);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });
});
