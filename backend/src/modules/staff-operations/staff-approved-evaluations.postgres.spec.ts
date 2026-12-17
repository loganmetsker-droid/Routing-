import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('staff approved evaluations with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (file: string) => require(join(process.cwd(), 'dist/backend/src', file));
  const schema = `trovan6_evaluations_${randomUUID().replace(/-/g, '')}`;
  let db: DataSource;
  let Organization: any; let User: any; let Session: any; let Revocation: any;
  let Event: any; let Contract: any; let Log: any; let Service: any;
  let entities: any[];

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
    Event = compiled('modules/staff-operations/entities/pilot-evaluation-event.entity.js').PilotEvaluationEvent;
    Contract = compiled('modules/staff-operations/entities/pilot-contract-event.entity.js').PilotContractEvent;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Service = compiled('modules/staff-operations/staff-revenue.service.js').StaffRevenueService;
    entities = [Organization, User, Session, Revocation, Event, Contract, Log];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture(options: { enabled?: boolean; approver?: boolean; provider?: 'workos' | 'local' } = {}) {
    const operator = await db.getRepository(Organization).save({ name: 'Synthetic Trovan', slug: randomUUID() });
    const customer = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    const actor = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic evaluation staff', authProvider: options.provider || 'workos',
      externalId: `user_${randomUUID()}` });
    const auth = await db.getRepository(Session).save({ userId: actor.id, organizationId: operator.id,
      email: actor.email, authProvider: options.provider || 'workos',
      providerSessionId: `session_${randomUUID()}`, roles: ['OWNER'] });
    const settings = { get: (key: string) => ({
      TROVAN_OPERATOR_ORGANIZATION_ID: operator.id,
      TROVAN_REVENUE_TERMS_ENABLED: 'true',
      TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS: actor.externalId,
      TROVAN_APPROVED_EVALUATIONS_ENABLED: options.enabled === false ? 'false' : 'true',
      TROVAN_EVALUATION_APPROVER_WORKOS_USER_IDS: options.approver === false ? '' : actor.externalId,
    })[key] };
    return { operator, customer, actor, auth, service: new Service(db, settings) };
  }

  const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
  const approval = (effectiveAt: string, scheduledEndAt: string, previous: string | null = null) => ({
    kind: 'approved', effectiveAt, scheduledEndAt, expectedPreviousEventId: previous,
    approvalReference: 'Internal approval EVAL-2026-001',
    reason: 'Reviewed customer evaluation with a named owner and end date.',
  });

  it('reads one organization evaluation state and commits a target-scoped audit before response', async () => {
    const f = await fixture();
    const other = await fixture();
    const first = await f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
      approval(days(-1), days(2)));
    await other.service.recordEvaluationEvent(other.customer.id, other.actor.id, other.auth.id,
      approval(days(-1), days(2)));
    const result = await f.service.organizationEvaluation(f.customer.id, f.actor.id, f.auth.id,
      'evaluation-read-one');
    expect(result).toMatchObject({ organizationId: f.customer.id, state: 'active',
      latest: { id: first.id, kind: 'approved', approvalReference: 'Internal approval EVAL-2026-001' } });
    expect(JSON.stringify(result)).not.toContain(other.customer.id);
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Log).findOneByOrFail({ organizationId: f.customer.id,
        actorId: f.actor.id, action: 'pilot_evaluation.read_organization' })).toMatchObject({
        newValue: { latestEventId: first.id, requestId: 'evaluation-read-one' },
      });
    } finally { await fresh.destroy(); }
  });

  it('returns scheduled, expired and ended states from effective history without treating them as active', async () => {
    const scheduled = await fixture();
    await scheduled.service.recordEvaluationEvent(scheduled.customer.id, scheduled.actor.id,
      scheduled.auth.id, approval(days(1), days(2)));
    expect(await scheduled.service.organizationEvaluation(scheduled.customer.id, scheduled.actor.id,
      scheduled.auth.id)).toMatchObject({ state: 'scheduled' });
    const expired = await fixture();
    const first = await expired.service.recordEvaluationEvent(expired.customer.id, expired.actor.id,
      expired.auth.id, approval(days(-3), days(-1)));
    expect(await expired.service.organizationEvaluation(expired.customer.id, expired.actor.id,
      expired.auth.id)).toMatchObject({ state: 'expired' });
    await expired.service.recordEvaluationEvent(expired.customer.id, expired.actor.id, expired.auth.id, {
      kind: 'ended', effectiveAt: days(-.5), scheduledEndAt: null,
      expectedPreviousEventId: first.id, approvalReference: 'Internal closure EVAL-2026-001',
      reason: 'Evaluation was closed after the scheduled end.',
    });
    expect(await expired.service.organizationEvaluation(expired.customer.id, expired.actor.id,
      expired.auth.id)).toMatchObject({ state: 'ended' });
  });

  it('denies disabled, unapproved, revoked and invalid evaluation reads without returning history', async () => {
    const disabled = await fixture({ enabled: false });
    await expect(disabled.service.organizationEvaluation(disabled.customer.id, disabled.actor.id,
      disabled.auth.id)).rejects.toThrow('not enabled');
    const unapproved = await fixture({ approver: false });
    await expect(unapproved.service.organizationEvaluation(unapproved.customer.id, unapproved.actor.id,
      unapproved.auth.id)).rejects.toThrow('not configured');
    const f = await fixture();
    await expect(f.service.organizationEvaluation(f.operator.id, f.actor.id, f.auth.id))
      .rejects.toThrow('customer organization');
    await expect(f.service.organizationEvaluation(randomUUID(), f.actor.id, f.auth.id))
      .rejects.toThrow('not found');
    await db.getRepository(Session).update({ id: f.auth.id }, { revokedAt: new Date() });
    await expect(f.service.organizationEvaluation(f.customer.id, f.actor.id, f.auth.id))
      .rejects.toThrow('expired');
  });

  it('does not return an evaluation when the read audit fails', async () => {
    const f = await fixture();
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_evaluation_read_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'pilot_evaluation.read_organization' AND NEW.organization_id = '${f.customer.id}' THEN
        RAISE EXCEPTION 'synthetic evaluation read audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_evaluation_read_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_evaluation_read_audit()`);
    try {
      await expect(f.service.organizationEvaluation(f.customer.id, f.actor.id, f.auth.id))
        .rejects.toThrow('synthetic evaluation read audit failure');
    } finally {
      await db.query(`DROP TRIGGER reject_evaluation_read_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_evaluation_read_audit()`);
    }
  });

  it('counts effective active and new approved evaluations without treating them as cash or public trials', async () => {
    const f = await fixture();
    const baseline = await f.service.overview(f.actor.id, f.auth.id);
    const first = await f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
      approval(days(-2), days(2)), 'evaluation-approved-1');
    const pending = await fixture();
    await pending.service.recordEvaluationEvent(pending.customer.id, pending.actor.id, pending.auth.id,
      approval(days(1), days(5)));
    const expired = await fixture();
    await expired.service.recordEvaluationEvent(expired.customer.id, expired.actor.id, expired.auth.id,
      approval(days(-4), days(-1)));
    const snapshot = await f.service.overview(f.actor.id, f.auth.id, 'evaluation-overview-1');
    expect(snapshot).toMatchObject({ collectedRecurring: { state: 'unavailable' },
      approvedEvaluations: { state: 'available',
        activeCount: baseline.approvedEvaluations.activeCount + 1,
        newApproved30d: baseline.approvedEvaluations.newApproved30d + 2 } });
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Event).findOneByOrFail({ id: first.id })).toMatchObject({
        organizationId: f.customer.id, approvedByUserId: f.actor.id,
      });
      expect(await fresh.getRepository(Log).findOneByOrFail({ entityId: first.id,
        action: 'pilot_evaluation.record' })).toMatchObject({ organizationId: f.customer.id,
        actorId: f.actor.id, newValue: { requestId: 'evaluation-approved-1' } });
    } finally { await fresh.destroy(); }
  });

  it('ends an evaluation and refuses stale or invalid transitions', async () => {
    const f = await fixture();
    const initial = await f.service.overview(f.actor.id, f.auth.id);
    const first = await f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
      approval(days(-2), days(2)));
    await expect(f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
      approval(days(-1), days(3)))).rejects.toThrow('refresh');
    await f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id, {
      kind: 'ended', effectiveAt: days(-1), scheduledEndAt: null,
      expectedPreviousEventId: first.id, approvalReference: 'Internal closure EVAL-2026-001',
      reason: 'Evaluation ended early after customer and owner review.',
    });
    const result = await f.service.overview(f.actor.id, f.auth.id);
    expect(result.approvedEvaluations.activeCount).toBe(initial.approvedEvaluations.activeCount);
    expect(result.approvedEvaluations.newApproved30d).toBe(initial.approvedEvaluations.newApproved30d + 1);
    await expect(f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id, {
      kind: 'ended', effectiveAt: days(0), scheduledEndAt: null,
      expectedPreviousEventId: first.id, approvalReference: 'Internal closure EVAL-2026-001',
      reason: 'Another attempted closure should be rejected as stale.',
    })).rejects.toThrow('refresh');
  });

  it('denies disabled, unapproved, non-WorkOS, revoked, wrong-target and malformed requests', async () => {
    const disabled = await fixture({ enabled: false });
    await expect(disabled.service.recordEvaluationEvent(disabled.customer.id, disabled.actor.id,
      disabled.auth.id, approval(days(-1), days(2)))).rejects.toThrow('not enabled');
    expect((await disabled.service.overview(disabled.actor.id, disabled.auth.id)).approvedEvaluations)
      .toMatchObject({ state: 'unavailable' });
    const unapproved = await fixture({ approver: false });
    await expect(unapproved.service.recordEvaluationEvent(unapproved.customer.id, unapproved.actor.id,
      unapproved.auth.id, approval(days(-1), days(2)))).rejects.toThrow('Evaluation approval is not configured');
    const local = await fixture({ provider: 'local' });
    await expect(local.service.recordEvaluationEvent(local.customer.id, local.actor.id,
      local.auth.id, approval(days(-1), days(2)))).rejects.toThrow('Evaluation approver access required');
    const f = await fixture();
    await expect(f.service.recordEvaluationEvent(f.operator.id, f.actor.id, f.auth.id,
      approval(days(-1), days(2)))).rejects.toThrow('Valid approved evaluation');
    await expect(f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
      approval(days(2), days(1)))).rejects.toThrow('Valid approved evaluation');
    await db.getRepository(Session).update({ id: f.auth.id }, { revokedAt: new Date() });
    await expect(f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
      approval(days(-1), days(2)))).rejects.toThrow('expired');
    expect(await db.getRepository(Event).countBy({ organizationId: f.customer.id })).toBe(0);
  });

  it('rolls back an approval when its durable audit insert fails', async () => {
    const f = await fixture();
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_evaluation_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'pilot_evaluation.record' AND NEW.organization_id = '${f.customer.id}' THEN
        RAISE EXCEPTION 'synthetic evaluation audit failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_evaluation_audit BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_evaluation_audit()`);
    try {
      await expect(f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
        approval(days(-1), days(2)))).rejects.toThrow('synthetic evaluation audit failure');
      expect(await db.getRepository(Event).countBy({ organizationId: f.customer.id })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_evaluation_audit ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_evaluation_audit()`);
    }
  });

  it('serializes competing first approvals so one stale request cannot create a second event', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([
      f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
        approval(days(-1), days(2))),
      f.service.recordEvaluationEvent(f.customer.id, f.actor.id, f.auth.id,
        approval(days(-1), days(3))),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(await db.getRepository(Event).countBy({ organizationId: f.customer.id })).toBe(1);
    expect(await db.getRepository(Log).countBy({ organizationId: f.customer.id,
      action: 'pilot_evaluation.record' })).toBe(1);
  });

  it('migrates immutable evaluation events up and down', async () => {
    const migrationSchema = `trovan6_evaluation_migration_${randomUUID().replace(/-/g, '')}`;
    await db.query(`CREATE SCHEMA "${migrationSchema}"`);
    const migrationDb = await new DataSource({ type: 'postgres', url, schema: migrationSchema,
      extra: { options: `-c search_path=${migrationSchema},public` } }).initialize();
    const runner = migrationDb.createQueryRunner();
    try {
      await runner.connect();
      await runner.query('CREATE TABLE "organizations" ("id" uuid PRIMARY KEY)');
      await runner.query('CREATE TABLE "app_users" ("id" uuid PRIMARY KEY)');
      const Migration = compiled('database/migrations/1790041000000-PilotEvaluationEvents.js').PilotEvaluationEvents1790041000000;
      await new Migration().up(runner);
      const org = randomUUID(); const actor = randomUUID(); const event = randomUUID();
      await runner.query('INSERT INTO "organizations" ("id") VALUES ($1)', [org]);
      await runner.query('INSERT INTO "app_users" ("id") VALUES ($1)', [actor]);
      await runner.query(`INSERT INTO "pilot_evaluation_events"
        ("id", "organization_id", "kind", "effective_at", "scheduled_end_at", "approval_reference",
         "reason", "approved_by_user_id")
        VALUES ($1,$2,'approved',now() - interval '1 day',now() + interval '1 day',$3,$4,$5)`,
      [event, org, 'Internal approval EVAL-2026-001', 'Synthetic evaluation approval for migration test.', actor]);
      await expect(runner.query('UPDATE "pilot_evaluation_events" SET "reason" = $1 WHERE "id" = $2',
        ['changed', event])).rejects.toThrow('immutable');
      await expect(runner.query('DELETE FROM "pilot_evaluation_events" WHERE "id" = $1', [event]))
        .rejects.toThrow('immutable');
      await new Migration().down(runner);
      expect(await runner.query(`SELECT to_regclass('"${migrationSchema}"."pilot_evaluation_events"') AS relation`))
        .toMatchObject([{ relation: null }]);
    } finally { await runner.release(); await migrationDb.destroy(); }
  });
});
