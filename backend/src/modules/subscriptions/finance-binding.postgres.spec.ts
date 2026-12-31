import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DataSource, type EntityManager } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;
const suffix = () => randomUUID().replace(/-/g, '');

describe.skipIf(!url)('assisted recurring binding — isolated PostgreSQL, synthetic Stripe and Staff', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'binding_' + suffix();
  let db: DataSource;
  let Organization: any; let User: any; let Membership: any; let Session: any; let Revocation: any;
  let Event: any; let Log: any; let Binding: any; let orderDigest: any;
  let Subscription: any; let Receipt: any; let Billing: any;
  const connection = () => new DataSource({ type: 'postgres', url, schema,
    entities: [Organization, User, Membership, Session, Revocation, Event, Log, Subscription, Receipt],
    extra: { options: `-c search_path=${schema},public` } });

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) throw new Error('Isolated local audit database required');
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Event = compiled('modules/staff-operations/entities/pilot-contract-event.entity.js').PilotContractEvent;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Subscription = compiled('modules/subscriptions/entities/subscription.entity.js').Subscription;
    Receipt = compiled('modules/subscriptions/entities/stripe-webhook-event.entity.js').StripeWebhookEvent;
    Billing = compiled('modules/subscriptions/subscriptions.service.js').SubscriptionsService;
    const module = compiled('modules/subscriptions/finance-binding.service.js');
    Binding = module.FinanceBindingService;
    orderDigest = module.financeOrderDigest;
    db = await connection().initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  async function fixture(customer = 'cus_' + suffix(), id = 'sub_' + suffix()) {
    const org = (name: string) => db.getRepository(Organization).save({ name, slug: randomUUID() });
    const user = () => db.getRepository(User).save({ displayName: 'Synthetic',
      email: suffix() + '@example.test', authProvider: 'workos', externalId: 'user_' + suffix() });
    const operator = await org('Trovan');
    const fleet = await org('Fleet');
    const actor = await user();
    const owner = await user();
    await db.getRepository(Membership).save({ organizationId: fleet.id, userId: owner.id, role: 'OWNER', roles: ['OWNER'] });
    const signIn = () => db.getRepository(Session).save({ userId: actor.id, organizationId: operator.id,
      email: actor.email, authProvider: 'workos', providerSessionId: 'session_' + suffix() });
    const session = await signIn();
    const authorize = async () => ({ userId: actor.id, authSessionId: session.id });
    const terms = { organizationId: fleet.id, kind: 'contract', effectiveAt: new Date(Date.now() - 120_000),
      documentReference: 'Synthetic signed order', documentSha256: 'b'.repeat(64),
      monthlyBaseCents: 39900, recurringDiscountCents: 0, approvedByUserId: actor.id };
    const event = await db.getRepository(Event).save({ ...terms });
    const input = { requestId: randomUUID(), organizationId: fleet.id, ownerUserId: owner.id,
      contractEventId: event.id, documentSha256: terms.documentSha256, plan: 'starter',
      stripeCustomerId: customer, stripeSubscriptionId: id };
    const env = { TROVAN_FINANCE_BINDING_ENABLED: 'true', TROVAN_REVENUE_TERMS_ENABLED: 'true',
      SELF_SERVE_BILLING_ENABLED: 'false', TROVAN_OPERATOR_ORGANIZATION_ID: operator.id,
      TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS: actor.externalId, STRIPE_SECRET_KEY: 'sk_test_synthetic',
      STRIPE_PRICE_LAUNCH: 'price_Launch', TROVAN_FINANCE_STRIPE_ACCOUNT_ID: 'acct_Synthetic',
      TROVAN_FINANCE_BINDING_ORDER_SHA256: orderDigest(input) };
    const config = { get: (key: string) => env[key] };
    const now = Math.floor(Date.now() / 1000);
    const item = { quantity: 1, discounts: [], current_period_start: now - 60, current_period_end: now + 2592000,
      price: { id: env.STRIPE_PRICE_LAUNCH, active: true, livemode: false, type: 'recurring', currency: 'usd',
        unit_amount: 39900, billing_scheme: 'per_unit', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } } };
    const remote = { id, customer, livemode: false, currency: 'usd', status: 'active', cancel_at_period_end: false,
      cancel_at: null, canceled_at: null, discounts: [], pause_collection: null, pending_update: null,
      schedule: null, items: { has_more: false, data: [item] }, metadata: { organizationId: randomUUID() } };
    const stripe = { accounts: { retrieve: vi.fn(async () => ({ id: 'acct_Synthetic' })) },
      customers: { retrieve: vi.fn(async () => ({ object: 'customer', id: customer, livemode: false, discount: null })) },
      subscriptions: { retrieve: vi.fn(async () => structuredClone(remote)) } };
    const binding = new Binding(db, config, stripe);
    const preview = () => binding.run('preview', input, authorize);
    const confirm = (confirmation: string, gate?: (manager: EntityManager) => Promise<void>) =>
      binding.run('confirm', { ...input, confirmation }, authorize, gate);
    return { env, config, input, binding, authorize, preview, confirm, session, signIn, terms, remote, stripe, item };
  }

  it('recovers lost responses from a new session, with one atomic receipt and no service change', async () => {
    const f = await fixture();
    const { confirmation } = await f.preview();
    expect(await db.getRepository(Subscription).countBy({ organizationId: f.input.organizationId })).toBe(0);
    const results = await Promise.all([f.confirm(confirmation), f.confirm(confirmation)]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toMatchObject({ status: 'linked', subscriptionStatus: 'active', monthlyAmountCents: 39900 });
    const records = await db.getRepository(Log).findBy({ entityId: f.input.requestId });
    expect(records.map(r => r.action).sort()).toEqual(['subscription.binding_linked', 'subscription.binding_preview']);
    for (const privateValue of [f.input.stripeSubscriptionId, f.input.stripeCustomerId, confirmation, f.session.id,
      f.env.STRIPE_SECRET_KEY, f.input.documentSha256]) expect(JSON.stringify(records)).not.toContain(privateValue);
    expect(await db.getRepository(Organization).findOneByOrFail({ id: f.input.organizationId })).toMatchObject({ settings: {} });
    const fresh = await connection().initialize();
    try {
      const session = await f.signIn();
      f.stripe.subscriptions.retrieve.mockClear();
      const service = new Binding(fresh, f.config, f.stripe);
      const inspect = () => service.run('inspect', f.input, async () => ({ userId: session.userId, authSessionId: session.id }));
      expect(await inspect()).toEqual(results[0]);
      expect(await f.confirm(confirmation)).toEqual(results[0]);
      await expect(f.confirm('a'.repeat(64))).rejects.toThrow('Confirmation differs');
      expect(f.stripe.subscriptions.retrieve).not.toHaveBeenCalled();
      await fresh.getRepository(Subscription).update({ id: results[0].subscriptionId }, { stripeCustomerId: 'cus_' + suffix() });
      await expect(inspect()).rejects.toThrow('operator review');
    } finally { await fresh.destroy(); }
  });

  it('serializes competing previews that reuse a request across fleets', async () => {
    const f = await fixture();
    const g = await fixture();
    g.input.requestId = f.input.requestId;
    g.env.TROVAN_FINANCE_BINDING_ORDER_SHA256 = orderDigest(g.input);
    const settled = await Promise.allSettled([f.preview(), g.preview()]);
    expect(settled.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    const failure = settled.find(x => x.status === 'rejected') as PromiseRejectedResult;
    expect(failure.reason.message).toContain('already used');
    expect(await db.getRepository(Log).countBy({ entityId: f.input.requestId })).toBe(1);
  });

  it.each(['customer', 'subscription'])('rejects concurrent cross-fleet reuse of %s', async key => {
    const f = await fixture();
    const g = await fixture(key === 'customer' ? f.input.stripeCustomerId : undefined,
      key === 'subscription' ? f.input.stripeSubscriptionId : undefined);
    const a = await f.preview();
    const b = await g.preview();
    const settled = await Promise.allSettled([f.confirm(a.confirmation), g.confirm(b.confirmation)]);
    expect(settled.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    const failure = settled.find(x => x.status === 'rejected') as PromiseRejectedResult;
    expect(failure.reason.message).toContain('Existing subscription');
    const fleets = [f, g].map(x => ({ organizationId: x.input.organizationId }));
    expect(await db.getRepository(Subscription).count({ where: fleets })).toBe(1);
    expect(await db.getRepository(Log).count({ where: fleets.map(x => ({ ...x, action: 'subscription.binding_linked' })) })).toBe(1);
  });

  it('rolls back both inserts if the final Staff authorization check fails', async () => {
    const f = await fixture();
    const { confirmation } = await f.preview();
    let checks = 0;
    await expect(f.confirm(confirmation, async () => {
      if (++checks === 2) throw new Error('Staff approval expired');
    })).rejects.toThrow('approval expired');
    expect(await db.getRepository(Subscription).countBy({ organizationId: f.input.organizationId })).toBe(0);
    expect(await db.getRepository(Log).countBy({ entityId: f.input.requestId })).toBe(1);
    await expect(f.confirm(confirmation)).resolves.toMatchObject({ status: 'linked' });
  });

  it('rejects a customer discount added after the preview without linking', async () => {
    const f = await fixture();
    const { confirmation } = await f.preview();
    f.stripe.customers.retrieve.mockResolvedValueOnce({
      object: 'customer', id: f.input.stripeCustomerId, livemode: false, discount: { id: 'di_late' },
    });
    await expect(f.confirm(confirmation)).rejects.toThrow('Stripe customer');
    expect(f.stripe.customers.retrieve).toHaveBeenCalledTimes(2);
    expect(await db.getRepository(Subscription).countBy({ organizationId: f.input.organizationId })).toBe(0);
    expect(await db.getRepository(Log).countBy({ entityId: f.input.requestId })).toBe(1);
  });

  it('binds a pending confirmation to the original MFA proof even under the same Staff login', async () => {
    const f = await fixture();
    const staff = { ...await f.authorize(), proofId: randomUUID() };
    const { confirmation } = await f.binding.run('preview', f.input, async () => staff);
    const input = { ...f.input, confirmation };
    await expect(f.binding.run('confirm', input, async () => ({ ...staff, proofId: randomUUID() })))
      .rejects.toThrow('Fresh Finance');
    await expect(f.binding.run('confirm', input, async () => staff)).resolves.toMatchObject({ status: 'linked' });
    expect(JSON.stringify(await db.getRepository(Log).findBy({ entityId: input.requestId }))).not.toContain(staff.proofId);
  });

  it('rolls back the link if the final access deadline expires after receipt validation', async () => {
    const f = await fixture();
    const { confirmation } = await f.preview();
    const finish = async (manager: EntityManager) => {
      if (await manager.getRepository(Subscription).countBy({ organizationId: f.input.organizationId })) {
        throw new Error('Access deadline exceeded');
      }
    };
    await expect(f.binding.run('confirm', { ...f.input, confirmation }, f.authorize, undefined, finish))
      .rejects.toThrow('Access deadline exceeded');
    expect(await db.getRepository(Subscription).countBy({ organizationId: f.input.organizationId })).toBe(0);
    expect(await db.getRepository(Log).countBy({ entityId: f.input.requestId })).toBe(1);
  });

  it.each([{ stripeCustomerId: 'cus_Drift' }, { plan: 'professional' }, { status: 'past_due' },
    { cancelAtPeriodEnd: true }, { currentPeriodStart: new Date(0) }, { canceledAt: new Date(0) }])
  ('rolls back a changed subscription postimage %# along with its receipt', async patch => {
    const f = await fixture();
    const { confirmation } = await f.preview();
    const alter = async (manager: EntityManager) => {
      await manager.getRepository(Subscription).update({ organizationId: f.input.organizationId }, patch);
    };
    await expect(f.confirm(confirmation, alter)).rejects.toThrow('Stored binding');
    expect(await db.getRepository(Subscription).countBy({ organizationId: f.input.organizationId })).toBe(0);
    expect(await db.getRepository(Log).countBy({ entityId: f.input.requestId })).toBe(1);
  });

  it('does not issue a confirmation when its persisted preview was changed', async () => {
    const f = await fixture();
    const alter = async (manager: EntityManager) => {
      await manager.getRepository(Log).update({ entityId: f.input.requestId }, { newValue: { incomplete: true } });
    };
    await expect(f.binding.run('preview', f.input, f.authorize, alter)).rejects.toThrow('receipt');
    expect(await db.getRepository(Log).countBy({ entityId: f.input.requestId })).toBe(0);
  });

  it('rejects altered preview evidence before confirmation and on independent readback', async () => {
    const f = await fixture();
    const log = db.getRepository(Log);
    const { confirmation } = await f.preview();
    const preview = await log.findOneByOrFail({ entityId: f.input.requestId });
    await log.update({ id: preview.id }, { newValue: { ...preview.newValue, plan: 'professional' } });
    await expect(f.confirm(confirmation)).rejects.toThrow('receipt');
    await log.update({ id: preview.id }, { newValue: preview.newValue });
    await f.confirm(confirmation);
    await log.update({ id: preview.id }, { newValue: { ...preview.newValue, end: preview.newValue.end + 1 } });
    await expect(f.binding.run('inspect', f.input, f.authorize)).rejects.toThrow('receipt');
  });

  it('fails closed on stale terms, stale confirmation, price drift, and in-flight Staff revocation', async () => {
    const f = await fixture();
    const a = await f.preview();
    const b = await f.preview();
    await expect(f.confirm(a.confirmation)).rejects.toThrow('Fresh Finance');
    const next = await f.signIn();
    await expect(f.binding.run('confirm', { ...f.input, confirmation: b.confirmation },
      async () => ({ authSessionId: next.id, userId: next.userId }))).rejects.toThrow('Fresh Finance');
    f.item.price.unit_amount++;
    await expect(f.confirm(b.confirmation)).rejects.toThrow('Stripe facts');
    f.item.price.unit_amount--;
    await db.getRepository(Event).save({ ...f.terms, effectiveAt: new Date(Date.now() - 1000) });
    await expect(f.confirm(b.confirmation)).rejects.toThrow('signed terms');
    const g = await fixture();
    const c = await g.preview();
    g.stripe.subscriptions.retrieve.mockImplementationOnce(async () => {
      await db.getRepository(Session).update({ id: g.session.id }, { revokedAt: new Date() });
      return g.remote;
    });
    await expect(g.confirm(c.confirmation)).rejects.toThrow('Finance approver');
    expect(await db.getRepository(Subscription).count({ where: [f, g].map(x => ({ organizationId: x.input.organizationId })) })).toBe(0);
  });

  it('rolls back an incomplete link receipt and refuses to recover an altered receipt', async () => {
    const f = await fixture();
    const { confirmation } = await f.preview();
    const alter = async (manager: EntityManager) => {
      await manager.getRepository(Log).update({ entityId: f.input.requestId, action: 'subscription.binding_linked' },
        { newValue: { incomplete: true } });
    };
    await expect(f.confirm(confirmation, alter)).rejects.toThrow('receipt');
    expect(await db.getRepository(Subscription).countBy({ organizationId: f.input.organizationId })).toBe(0);
    expect(await db.getRepository(Log).countBy({ entityId: f.input.requestId })).toBe(1);
    const linked = await f.confirm(confirmation);
    const entry = await db.getRepository(Log).findOneByOrFail({ id: linked.receiptId });
    await db.getRepository(Log).update({ id: linked.receiptId }, { newValue: { ...entry.newValue, previewId: null } });
    await expect(f.binding.run('inspect', f.input, f.authorize)).rejects.toThrow('receipt');
  });

  it('rejects an early event then processes its normal redelivery exactly once after binding', async () => {
    const f = await fixture();
    const receipts = db.getRepository(Receipt);
    const service = new Billing(db.getRepository(Subscription), receipts, f.config);
    service.stripe = f.stripe;
    const event = { id: 'evt_' + suffix(), type: 'customer.subscription.updated', livemode: false,
      data: { object: { id: f.input.stripeSubscriptionId } } };
    await expect(service.handleWebhookEvent(event)).rejects.toThrow('requires retry');
    expect(await receipts.countBy({ stripeEventId: event.id })).toBe(0);
    const result = await f.confirm((await f.preview()).confirmation);
    f.remote.status = 'past_due';
    f.stripe.subscriptions.retrieve.mockClear();
    await Promise.all([service.handleWebhookEvent(event), service.handleWebhookEvent(event)]);
    expect(f.stripe.subscriptions.retrieve).toHaveBeenCalledTimes(1);
    expect(await receipts.countBy({ stripeEventId: event.id })).toBe(1);
    await expect(f.binding.run('inspect', f.input, f.authorize)).resolves.toMatchObject({
      receiptId: result.receiptId, subscriptionStatus: 'past_due',
    });
  });
});
