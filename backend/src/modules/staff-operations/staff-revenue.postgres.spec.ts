import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('staff signed-order revenue with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (file: string) => require(join(process.cwd(), 'dist/backend/src', file));
  const schema = `trovan6_revenue_${randomUUID().replace(/-/g, '')}`;
  let db: DataSource;
  let Organization: any; let User: any; let Session: any; let Revocation: any;
  let Event: any; let Log: any; let Service: any;
  let entities: any[];
  const documentSha256 = 'a'.repeat(64);

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Event = compiled('modules/staff-operations/entities/pilot-contract-event.entity.js').PilotContractEvent;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Service = compiled('modules/staff-operations/staff-revenue.service.js').StaffRevenueService;
    entities = [Organization, User, Session, Revocation, Event, Log];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture(options: { enabled?: boolean; approver?: boolean;
    collections?: { getStaffCollectedRecurring: (asOf: Date, operatorId: string) => Promise<unknown> };
    invoiceStatus?: (asOf: Date, organizationIds: string[]) => Promise<unknown> } = {}) {
    const operator = await db.getRepository(Organization).save({ name: 'Synthetic Trovan', slug: randomUUID() });
    const customer = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    const actor = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic finance staff', authProvider: 'workos', externalId: `user_${randomUUID()}` });
    const auth = await db.getRepository(Session).save({ userId: actor.id, organizationId: operator.id,
      email: actor.email, authProvider: 'workos', providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    const config = { get: (key: string) => ({
      TROVAN_OPERATOR_ORGANIZATION_ID: operator.id,
      TROVAN_REVENUE_TERMS_ENABLED: options.enabled === false ? 'false' : 'true',
      TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS: options.approver === false ? '' : actor.externalId,
      TROVAN_INVOICE_STATUS_ENABLED: options.invoiceStatus ? 'true' : 'false',
    })[key] };
    return { operator, customer, actor, auth, service: new Service(db, config, options.invoiceStatus
      ? { ...options.collections, getStaffInvoiceStatus: options.invoiceStatus } : options.collections) };
  }

  const terms = (effectiveAt: string, expectedPreviousEventId: string | null = null) => ({
    kind: 'contract', effectiveAt, expectedPreviousEventId,
    documentReference: 'Signed pilot order SUP-2026-001', documentSha256,
    monthlyBaseCents: 89_900, recurringDiscountCents: 10_000,
  });
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  it('audits overlapping company evidence, uses authoritative company names and denies in-flight staff revocation', async () => {
    let requests = 0;
    const f = await fixture({ invoiceStatus: async (asOf, ids) => {
      requests += 1;
      expect(ids).toContain(f.customer.id);
      expect(ids).not.toContain(f.operator.id);
      if (requests === 2) await db.getRepository(Session).update({ id: f.auth.id }, { revokedAt: new Date() });
      return { state: 'available', mode: 'test', checkedAt: asOf.toISOString(), paidWindowDays: 45,
        paidCompanies: 1, pastDueCompanies: 1, unverifiedCompanies: 0,
        companies: [{ organizationId: f.customer.id,
          paid: { state: 'verified', invoiceId: 'in_paid', amountCents: 39900, invoiceDate: daysAgo(1) },
          pastDue: { state: 'verified', invoiceId: 'in_due', amountCents: 20000, invoiceDate: daysAgo(2) },
        }],
      };
    } });
    const result = await f.service.invoiceStatus(f.actor.id, f.auth.id, 'invoice-read-one');
    expect(result).toMatchObject({ paidCompanies: 1, pastDueCompanies: 1,
      companies: [{ organizationName: f.customer.name, paid: { invoiceId: 'in_paid' },
        pastDue: { invoiceId: 'in_due' } }] });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Log).findOneByOrFail({ action: 'pilot_invoice_status.read',
        actorId: f.actor.id })).toMatchObject({ organizationId: f.operator.id,
        newValue: { requestId: 'invoice-read-one', actorSessionId: f.auth.id } });
    } finally { await fresh.destroy(); }
    await expect(f.service.invoiceStatus(f.actor.id, f.auth.id)).rejects.toThrow('expired');
    await expect(f.service.invoiceStatus(f.actor.id, f.auth.id)).rejects.toThrow('expired');
    expect(requests).toBe(2);
  });

  it('computes contracted USD run rate from effective approved terms, not invoices or future amendments', async () => {
    const f = await fixture();
    const other = await fixture();
    const first = await f.service.recordEvent(f.customer.id, f.actor.id, f.auth.id,
      terms(daysAgo(2)), 'order-record-one');
    await other.service.recordEvent(other.customer.id, other.actor.id, other.auth.id,
      { ...terms(daysAgo(1)), monthlyBaseCents: 39_900, recurringDiscountCents: 0 });
    const future = new Date(Date.now() + 86_400_000).toISOString();
    await f.service.recordEvent(f.customer.id, f.actor.id, f.auth.id,
      { ...terms(future, first.id), monthlyBaseCents: 100_000, recurringDiscountCents: 0 });
    const overview = await f.service.overview(f.actor.id, f.auth.id, 'revenue-read-one');
    // All finance-approved customer contracts in the same database count;
    // the future amendment does not replace today's $799 contract.
    expect(overview).toMatchObject({ currency: 'USD', source: 'approved_signed_order_terms',
      contractedMrrCents: 119_800, contractedArrCents: 1_437_600,
      contractedCustomers: 2, newContractedCustomers30d: 2,
      collectedRecurring: { state: 'unavailable' }, approvedEvaluations: { state: 'unavailable' } });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Event).findOneByOrFail({ id: first.id })).toMatchObject({
        organizationId: f.customer.id, approvedByUserId: f.actor.id,
        monthlyBaseCents: 89_900, recurringDiscountCents: 10_000,
      });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: first.id,
        action: 'pilot_contract.record_terms' })).toMatchObject({ actorId: f.actor.id,
        organizationId: f.customer.id, newValue: { requestId: 'order-record-one' } });
      expect(await fresh.getRepository(Log).findOneByOrFail({ action: 'pilot_contract.read_overview',
        actorId: f.actor.id })).toMatchObject({ organizationId: f.operator.id,
        newValue: { requestId: 'revenue-read-one' } });
    } finally { await fresh.destroy(); }
  });

  it('records termination only after a contract and excludes terminated customers after its effective time', async () => {
    const f = await fixture();
    const baseline = await f.service.overview(f.actor.id, f.auth.id);
    const first = await f.service.recordEvent(f.customer.id, f.actor.id, f.auth.id, terms(daysAgo(2)));
    const active = await f.service.overview(f.actor.id, f.auth.id);
    expect(active.contractedMrrCents).toBe(baseline.contractedMrrCents + 79_900);
    expect(active.contractedCustomers).toBe(baseline.contractedCustomers + 1);
    expect(active.newContractedCustomers30d).toBe(baseline.newContractedCustomers30d + 1);
    await f.service.recordEvent(f.customer.id, f.actor.id, f.auth.id, {
      ...terms(daysAgo(1), first.id), kind: 'terminated', monthlyBaseCents: 0,
      recurringDiscountCents: 0, documentReference: 'Signed period-end termination',
    });
    const result = await f.service.overview(f.actor.id, f.auth.id);
    expect(result.contractedMrrCents).toBe(baseline.contractedMrrCents);
    expect(result.contractedCustomers).toBe(baseline.contractedCustomers);
    expect(result.newContractedCustomers30d).toBe(baseline.newContractedCustomers30d + 1);
    expect((await db.getRepository(Event).find({ where: { organizationId: f.customer.id } }))).toHaveLength(2);
    expect((await db.getRepository(Event).findOne({ where: { organizationId: f.customer.id },
      order: { effectiveAt: 'DESC' } })).kind).toBe('terminated');
  });

  it('keeps provider-backed 30-day collections separate and denies a session revoked during refresh', async () => {
    let callCount = 0;
    const collections = { getStaffCollectedRecurring: async (asOf: Date, operatorId: string) => {
      callCount += 1;
      expect(asOf).toBeInstanceOf(Date);
      expect(operatorId).toBe(f.operator.id);
      if (callCount === 2) await db.getRepository(Session).update({ id: f.auth.id }, { revokedAt: new Date() });
      return { state: 'available', source: 'verified_stripe_invoice_payments', amountCents: 39_900,
        windowStart: new Date(asOf.getTime() - 30 * 86_400_000).toISOString(),
        windowEnd: asOf.toISOString(), mode: 'test' };
    } };
    const f = await fixture({ collections });
    const result = await f.service.overview(f.actor.id, f.auth.id);
    expect(result).toMatchObject({ contractedMrrCents: expect.any(Number),
      collectedRecurring: { state: 'available', amountCents: 39_900 } });
    await expect(f.service.overview(f.actor.id, f.auth.id)).rejects.toThrow('expired');
    expect(callCount).toBe(2);
    await expect(f.service.overview(f.actor.id, f.auth.id)).rejects.toThrow('expired');
    expect(callCount).toBe(2);
  });

  it('denies disabled ledger, unapproved finance staff, stale terms, and revoked login', async () => {
    const disabled = await fixture({ enabled: false });
    await expect(disabled.service.recordEvent(disabled.customer.id, disabled.actor.id, disabled.auth.id,
      terms(daysAgo(1)))).rejects.toThrow('not enabled');
    await expect(disabled.service.overview(disabled.actor.id, disabled.auth.id)).rejects.toThrow('not enabled');
    const unapproved = await fixture({ approver: false });
    await expect(unapproved.service.recordEvent(unapproved.customer.id, unapproved.actor.id, unapproved.auth.id,
      terms(daysAgo(1)))).rejects.toThrow('Finance approval is not configured');
    const f = await fixture();
    const first = await f.service.recordEvent(f.customer.id, f.actor.id, f.auth.id, terms(daysAgo(2)));
    await expect(f.service.recordEvent(f.customer.id, f.actor.id, f.auth.id,
      terms(daysAgo(1)))).rejects.toThrow('refresh');
    await expect(f.service.recordEvent(f.operator.id, f.actor.id, f.auth.id,
      terms(daysAgo(1)))).rejects.toThrow('signed USD pilot terms');
    await db.getRepository(Session).update({ id: f.auth.id }, { revokedAt: new Date() });
    await expect(f.service.overview(f.actor.id, f.auth.id)).rejects.toThrow('expired');
    expect(await db.getRepository(Event).countBy({ organizationId: f.customer.id })).toBe(1);
    expect(first.approvedByUserId).toBe(f.actor.id);
  });

  it('rolls back a contract event if its audit cannot commit', async () => {
    const f = await fixture();
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_revenue_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'pilot_contract.record_terms' AND NEW.organization_id = '${f.customer.id}' THEN
        RAISE EXCEPTION 'synthetic revenue audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_revenue_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_revenue_audit()`);
    try {
      await expect(f.service.recordEvent(f.customer.id, f.actor.id, f.auth.id,
        terms(daysAgo(1)))).rejects.toThrow('synthetic revenue audit failure');
      expect(await db.getRepository(Event).countBy({ organizationId: f.customer.id })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_revenue_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_revenue_audit()`);
    }
  });

  it('migrates an immutable order-event table up and down', async () => {
    const migrationSchema = `trovan6_revenue_migration_${randomUUID().replace(/-/g, '')}`;
    await db.query(`CREATE SCHEMA "${migrationSchema}"`);
    const migrationDb = await new DataSource({ type: 'postgres', url, schema: migrationSchema,
      extra: { options: `-c search_path=${migrationSchema},public` } }).initialize();
    const runner = migrationDb.createQueryRunner();
    try {
      await runner.connect();
      await runner.query('CREATE TABLE "organizations" ("id" uuid PRIMARY KEY)');
      await runner.query('CREATE TABLE "app_users" ("id" uuid PRIMARY KEY)');
      const Migration = compiled('database/migrations/1790039000000-PilotContractEvents.js').PilotContractEvents1790039000000;
      await new Migration().up(runner);
      const org = randomUUID(); const actor = randomUUID(); const event = randomUUID();
      await runner.query('INSERT INTO "organizations" ("id") VALUES ($1)', [org]);
      await runner.query('INSERT INTO "app_users" ("id") VALUES ($1)', [actor]);
      await runner.query(`INSERT INTO "pilot_contract_events"
        ("id", "organization_id", "kind", "effective_at", "document_reference", "document_sha256",
         "monthly_base_cents", "recurring_discount_cents", "approved_by_user_id")
        VALUES ($1,$2,'contract',now(),'Signed test order',$3,39900,0,$4)`, [event, org, documentSha256, actor]);
      await expect(runner.query('UPDATE "pilot_contract_events" SET "monthly_base_cents" = 1 WHERE "id" = $1',
        [event])).rejects.toThrow('immutable');
      await expect(runner.query('DELETE FROM "pilot_contract_events" WHERE "id" = $1', [event]))
        .rejects.toThrow('immutable');
      await new Migration().down(runner);
      expect(await runner.query(`SELECT to_regclass('"${migrationSchema}"."pilot_contract_events"') AS relation`))
        .toMatchObject([{ relation: null }]);
    } finally { await runner.release(); await migrationDb.destroy(); }
  });
});
