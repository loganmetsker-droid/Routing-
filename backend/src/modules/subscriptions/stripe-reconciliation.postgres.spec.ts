import { DataSource } from 'typeorm';
import { createRequire } from 'module';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import request from 'supertest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Stripe reconciliation — real PostgreSQL transactions', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `billing_${randomUUID().replace(/-/g, '')}`;
  let db: DataSource;
  let Subscription: any; let Receipt: any; let Service: any;
  const options = () => ({ type: 'postgres' as const, url, schema,
    entities: [Subscription, Receipt], extra: { options: `-c search_path=${schema},public` } });

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Isolated local audit database required');
    }
    Subscription = compiled('modules/subscriptions/entities/subscription.entity.js').Subscription;
    Receipt = compiled('modules/subscriptions/entities/stripe-webhook-event.entity.js').StripeWebhookEvent;
    Service = compiled('modules/subscriptions/subscriptions.service.js').SubscriptionsService;
    const setup = new DataSource({ ...options(), entities: [Subscription] }); await setup.initialize();
    await setup.query(`CREATE SCHEMA "${schema}"`);
    await setup.synchronize();
    const Migration = compiled('database/migrations/1762700000000-AddStripeWebhookEvents.js').AddStripeWebhookEvents1762700000000;
    const runner = setup.createQueryRunner(); await runner.connect();
    try { await new Migration().up(runner); }
    finally { await runner.release(); await setup.destroy(); }
    db = new DataSource(options()); await db.initialize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  function bind(connection = db, key = 'sk_test_synthetic', selfServeBillingEnabled = false) {
    const config = { get: (name: string, fallback?: string) =>
      name === 'STRIPE_SECRET_KEY' ? key : name === 'STRIPE_WEBHOOK_SECRET' ? 'whsec_synthetic' :
        name === 'SELF_SERVE_BILLING_ENABLED' ? String(selfServeBillingEnabled) : fallback };
    const service = new Service(connection.getRepository(Subscription), connection.getRepository(Receipt), config);
    const retrieve = vi.fn(); const update = vi.fn();
    service.stripe = { subscriptions: { retrieve, update } };
    return { service, retrieve, update, config };
  }
  async function fixture(selfServeBillingEnabled = false) {
    const id = randomUUID().replace(/-/g, '');
    const local = await db.getRepository(Subscription).save({ userId: randomUUID(), organizationId: randomUUID(),
      stripeSubscriptionId: `sub_${id}`, stripeCustomerId: `cus_${id}`, plan: 'professional', status: 'incomplete',
      currentPeriodStart: new Date('2026-08-01Z'), currentPeriodEnd: new Date('2026-09-01Z'), cancelAtPeriodEnd: false });
    const remote = { id: local.stripeSubscriptionId, customer: local.stripeCustomerId, livemode: false, status: 'active',
      cancel_at_period_end: false, canceled_at: null,
      items: { has_more: false, data: [{ current_period_start: 1788220800, current_period_end: 1790812800 }] },
      metadata: { organizationId: randomUUID(), userId: randomUUID(), plan: 'enterprise' } };
    const bound = bind(db, 'sk_test_synthetic', selfServeBillingEnabled);
    bound.retrieve.mockImplementation(async () => structuredClone(remote));
    return { local, remote, ...bound };
  }
  function event(f: Awaited<ReturnType<typeof fixture>>, type = 'invoice.payment_succeeded', created = 100) {
    const object = type.startsWith('customer.subscription.')
      ? { id: f.local.stripeSubscriptionId, status: 'active' }
      : { parent: { type: 'subscription_details', subscription_details: { subscription: f.local.stripeSubscriptionId } } };
    return { id: `evt_${randomUUID().replace(/-/g, '')}`, type, created, livemode: false, data: { object } };
  }
  const read = (id: string) => db.getRepository(Subscription).findOneByOrFail({ id });
  const receipt = (id: string) => db.getRepository(Receipt).findOneBy({ stripeEventId: id });

  it('atomically deduplicates concurrent delivery and survives lost HTTP acknowledgement', async () => {
    const f = await fixture(); const e = event(f);
    await Promise.all(Array.from({ length: 8 }, () => f.service.handleWebhookEvent(e)));
    expect(f.retrieve).toHaveBeenCalledTimes(1);
    expect((await read(f.local.id)).status).toBe('active');
    expect(await db.getRepository(Receipt).countBy({ stripeEventId: e.id })).toBe(1);
    expect((await receipt(e.id)).processedAt).toBeInstanceOf(Date);
    const connection = new DataSource(options()); await connection.initialize();
    try {
      const fresh = bind(connection);
      await fresh.service.handleWebhookEvent(e);
      expect(fresh.retrieve).not.toHaveBeenCalled();
      expect((await fresh.service.getSubscription(f.local.id, f.local.organizationId)).status).toBe('active');
    } finally { await connection.destroy(); }
  });

  it('keeps current past-due/canceled state when older success or update arrives later', async () => {
    const f = await fixture(); f.remote.status = 'past_due';
    await f.service.handleWebhookEvent(event(f, 'invoice.payment_failed', 200));
    await f.service.handleWebhookEvent(event(f, 'invoice.payment_succeeded', 100));
    expect((await read(f.local.id)).status).toBe('past_due');
    f.remote.status = 'canceled'; f.remote.canceled_at = 1789000000 as any;
    await f.service.handleWebhookEvent(event(f, 'customer.subscription.deleted', 300));
    await f.service.handleWebhookEvent(event(f, 'customer.subscription.updated', 50));
    await f.service.handleWebhookEvent(event(f, 'invoice.payment_succeeded', 20));
    const current = await read(f.local.id);
    expect(current.status).toBe('canceled');
    expect(current.canceledAt.toISOString()).toBe(new Date(1789000000 * 1000).toISOString());
  });

  it('serializes distinct event fetches, not just their writes', async () => {
    const f = await fixture();
    let release!: () => void; let entered!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    f.retrieve.mockImplementationOnce(async () => { const snapshot = structuredClone(f.remote); entered(); await hold; return snapshot; });
    const first = f.service.handleWebhookEvent(event(f)); await enteredPromise;
    f.remote.status = 'past_due';
    const second = f.service.handleWebhookEvent(event(f, 'invoice.payment_failed'));
    try {
      await new Promise(resolve => setTimeout(resolve, 40)); expect(f.retrieve).toHaveBeenCalledTimes(1);
    } finally { release(); }
    await Promise.all([first, second]);
    expect(f.retrieve).toHaveBeenCalledTimes(2); expect((await read(f.local.id)).status).toBe('past_due');
  });

  it('rolls back a state write if receipt commit fails, then successfully retries', async () => {
    const f = await fixture(); const e = event(f);
    await db.query(`CREATE FUNCTION "${schema}".fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.stripe_event_id = '${e.id}' AND NEW.processed_at IS NOT NULL THEN
      RAISE EXCEPTION 'synthetic commit failure'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER synthetic_receipt_failure BEFORE UPDATE ON "${schema}".stripe_webhook_events
      FOR EACH ROW EXECUTE FUNCTION "${schema}".fail_receipt()`);
    try {
      await expect(f.service.handleWebhookEvent(e)).rejects.toThrow('retry or operator review');
      expect((await read(f.local.id)).status).toBe('incomplete'); expect(await receipt(e.id)).toBeNull();
    } finally {
      await db.query(`DROP TRIGGER synthetic_receipt_failure ON "${schema}".stripe_webhook_events`);
      await db.query(`DROP FUNCTION "${schema}".fail_receipt()`);
    }
    await f.service.handleWebhookEvent(e);
    expect((await read(f.local.id)).status).toBe('active'); expect((await receipt(e.id)).processedAt).toBeTruthy();
  });

  it('does not acknowledge provider timeouts/missing subscriptions and permits retry', async () => {
    const f = await fixture(); const e = event(f);
    f.retrieve.mockRejectedValueOnce(new Error('provider timeout containing sensitive data'));
    await expect(f.service.handleWebhookEvent(e)).rejects.toThrow('retry or operator review');
    expect(await receipt(e.id)).toBeNull(); expect((await read(f.local.id)).status).toBe('incomplete');
    await f.service.handleWebhookEvent(e); expect((await read(f.local.id)).status).toBe('active');
  });

  it.each(['customer', 'subscription', 'remote mode', 'event mode', 'account', 'context', 'status', 'period', 'partial items', 'invalid date'])
    ('rejects %s mismatches without mutating data or committing a receipt', async kind => {
      const f = await fixture(); const e: any = event(f);
      if (kind === 'customer') f.remote.customer = 'cus_foreign';
      if (kind === 'subscription') f.remote.id = 'sub_foreign';
      if (kind === 'remote mode') f.remote.livemode = true;
      if (kind === 'event mode') e.livemode = true;
      if (kind === 'account') e.account = 'acct_foreign';
      if (kind === 'context') e.context = 'acct_foreign';
      if (kind === 'status') f.remote.status = 'paused';
      if (kind === 'period') f.remote.items.data.push({ current_period_start: 1788220801, current_period_end: 1790812800 });
      if (kind === 'partial items') f.remote.items.has_more = true;
      if (kind === 'invalid date') f.remote.items.data[0].current_period_end = NaN;
      await expect(f.service.handleWebhookEvent(e)).rejects.toThrow();
      expect(await receipt(e.id)).toBeNull(); expect((await read(f.local.id)).status).toBe('incomplete');
    });

  it.each(['missing binding', 'missing organization', 'duplicate binding'])('fails closed for %s', async kind => {
    const f = await fixture(); const e = event(f);
    if (kind === 'missing binding') await db.getRepository(Subscription).update(f.local.id, { stripeSubscriptionId: 'sub_other' });
    if (kind === 'missing organization') await db.getRepository(Subscription).update(f.local.id, { organizationId: null });
    if (kind === 'duplicate binding') await db.getRepository(Subscription).save({ ...f.local, id: randomUUID(), organizationId: randomUUID() });
    await expect(f.service.handleWebhookEvent(e)).rejects.toThrow('retry or operator review');
    expect(f.retrieve).not.toHaveBeenCalled(); expect(await receipt(e.id)).toBeNull();
  });

  it('records refunds/standalone invoices without creating entitlements or changing status', async () => {
    const f = await fixture();
    const refund = event(f, 'charge.refunded'); const standalone = event(f); standalone.data.object = {} as any;
    await f.service.handleWebhookEvent(refund); await f.service.handleWebhookEvent(standalone);
    expect(f.retrieve).not.toHaveBeenCalled(); expect((await read(f.local.id)).status).toBe('incomplete');
    expect((await receipt(refund.id)).processedAt).toBeTruthy(); expect((await receipt(standalone.id)).processedAt).toBeTruthy();
    await expect(f.service.createSubscription({})).rejects.toThrow('Self-service billing is disabled');
  });

  it('rejects test events with a live-mode key before a provider call', async () => {
    const f = await fixture(); const live = bind(db, 'sk_live_synthetic_not_a_credential'); const e = event(f);
    await expect(live.service.handleWebhookEvent(e)).rejects.toThrow('configured account or mode');
    expect(live.retrieve).not.toHaveBeenCalled(); expect(await receipt(e.id)).toBeNull();
  });

  it('does not treat malformed subscription invoices as standalone invoices', async () => {
    const f = await fixture(); const e = event(f);
    e.data.object = { parent: { type: 'subscription_details', subscription_details: {} } } as any;
    await expect(f.service.handleWebhookEvent(e)).rejects.toThrow('retry or operator review');
    expect(f.retrieve).not.toHaveBeenCalled(); expect(await receipt(e.id)).toBeNull();
  });

  it('rejects ambiguous cancellation bindings without contacting Stripe', async () => {
    const f = await fixture(true);
    await db.getRepository(Subscription).save({ ...f.local, id: randomUUID(), organizationId: randomUUID() });
    await expect(f.service.cancelSubscription(f.local.id, f.local.organizationId)).rejects.toThrow('binding requires operator review');
    expect(f.update).not.toHaveBeenCalled();
  });

  it('supports legacy/expanded invoice references and preserves manually approved identity and plan', async () => {
    const f = await fixture(); const e = event(f);
    e.data.object = { subscription: { id: f.local.stripeSubscriptionId } } as any;
    await f.service.handleWebhookEvent(e);
    expect(await read(f.local.id)).toMatchObject({ plan: f.local.plan, userId: f.local.userId,
      organizationId: f.local.organizationId, stripeCustomerId: f.local.stripeCustomerId,
      currentPeriodStart: new Date(1788220800 * 1000), currentPeriodEnd: new Date(1790812800 * 1000) });
  });

  it('serializes period-end cancellation with webhook reconciliation and denies a foreign tenant', async () => {
    const f = await fixture(true);
    await expect(f.service.cancelSubscription(f.local.id, randomUUID())).rejects.toThrow('not found');
    expect(f.update).not.toHaveBeenCalled();
    let release!: () => void; let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    f.update.mockImplementation(async (_id, input) => {
      expect(input).toEqual({ cancel_at_period_end: true }); entered(); await hold;
      f.remote.cancel_at_period_end = true; f.remote.status = 'past_due'; return structuredClone(f.remote);
    });
    const cancel = f.service.cancelSubscription(f.local.id, f.local.organizationId); await started;
    const webhook = f.service.handleWebhookEvent(event(f));
    try { await new Promise(resolve => setTimeout(resolve, 40)); expect(f.retrieve).toHaveBeenCalledTimes(1); }
    finally { release(); }
    await Promise.all([cancel, webhook]);
    expect(await read(f.local.id)).toMatchObject({ cancelAtPeriodEnd: true, status: 'past_due' });
    f.update.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(f.service.cancelSubscription(f.local.id, f.local.organizationId)).rejects.toThrow();
    expect(await read(f.local.id)).toMatchObject({ cancelAtPeriodEnd: true, status: 'past_due' });
  });

  it('validates the remote customer binding before any cancellation mutation', async () => {
    const f = await fixture(true); f.remote.customer = 'cus_foreign';
    await expect(f.service.cancelSubscription(f.local.id, f.local.organizationId)).rejects.toThrow('operator review');
    expect(f.update).not.toHaveBeenCalled(); expect((await read(f.local.id)).cancelAtPeriodEnd).toBe(false);
  });

  it('reads committed billing facts through a fresh backend HTTP instance and database session', async () => {
    const f = await fixture(); f.remote.status = 'past_due';
    await f.service.handleWebhookEvent(event(f));
    const connection = new DataSource(options()); await connection.initialize();
    const fresh = bind(connection);
    const Controller = compiled('modules/subscriptions/subscriptions.controller.js').SubscriptionsController;
    const ConfigService = require('@nestjs/config').ConfigService;
    const module = await Test.createTestingModule({ controllers: [Controller], providers: [
      { provide: Service, useValue: fresh.service }, { provide: ConfigService, useValue: fresh.config },
    ] }).compile();
    const app = module.createNestApplication();
    let organizationId = f.local.organizationId;
    // Synthetic test actor, not WorkOS or a production authentication claim.
    app.use((req: any, _res: any, next: any) => { req.user = { userId: f.local.userId, organizationId }; next(); });
    await app.init();
    try {
      const response = await request(app.getHttpServer()).get('/subscriptions/overview').expect(200);
      expect(response.body.activeSubscription).toMatchObject({ id: f.local.id, status: 'past_due', plan: 'professional' });
      expect(response.body.controls.selfServeEnabled).toBe(false);
      organizationId = randomUUID();
      expect((await request(app.getHttpServer()).get('/subscriptions/overview').expect(200)).body.subscriptions).toEqual([]);
      await request(app.getHttpServer()).get(`/subscriptions/${f.local.id}`).expect(404);
    } finally { await app.close(); await connection.destroy(); }
  });
});
