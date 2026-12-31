import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FinanceBindingInput, FinanceBindingService, financeOrderDigest } from './finance-binding.service';

function fixture() {
  const input: FinanceBindingInput = { requestId: randomUUID(), organizationId: randomUUID(), ownerUserId: randomUUID(),
    contractEventId: randomUUID(), documentSha256: 'c'.repeat(64), plan: 'professional',
    stripeCustomerId: 'cus_Review', stripeSubscriptionId: 'sub_Review' };
  const staff = { userId: randomUUID(), authSessionId: randomUUID() };
  const env = { TROVAN_FINANCE_BINDING_ENABLED: 'true', TROVAN_REVENUE_TERMS_ENABLED: 'true',
    SELF_SERVE_BILLING_ENABLED: 'false', TROVAN_OPERATOR_ORGANIZATION_ID: randomUUID(),
    TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS: 'user_Finance', STRIPE_SECRET_KEY: 'rk_test_synthetic',
    STRIPE_PRICE_SCALE: 'price_Scale', TROVAN_FINANCE_STRIPE_ACCOUNT_ID: 'acct_Synthetic',
    TROVAN_FINANCE_BINDING_ORDER_SHA256: financeOrderDigest(input) };
  const now = Math.floor(Date.now() / 1000);
  const price = { id: 'price_Scale', active: true, livemode: false, type: 'recurring', currency: 'usd',
    unit_amount: 89900, billing_scheme: 'per_unit', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } };
  const item = { quantity: 1, discounts: [], current_period_start: now - 60, current_period_end: now + 2592000, price };
  const remote = { id: input.stripeSubscriptionId, customer: input.stripeCustomerId, livemode: false, currency: 'usd',
    status: 'active', cancel_at_period_end: false, cancel_at: null, canceled_at: null, discounts: [], pause_collection: null,
    pending_update: null, schedule: null, items: { has_more: false, data: [item] } };
  const customer = { object: 'customer', id: input.stripeCustomerId, livemode: false, discount: null };
  const stripe = { accounts: { retrieve: vi.fn(async () => ({ id: 'acct_Synthetic' })) },
    customers: { retrieve: vi.fn(async () => customer) },
    subscriptions: { retrieve: vi.fn(async () => remote) } };
  const session = { authProvider: 'workos', organizationId: env.TROVAN_OPERATOR_ORGANIZATION_ID, providerSessionId: 'session_Finance' };
  const terms = { id: input.contractEventId, documentSha256: input.documentSha256, monthlyBaseCents: 89900,
    recurringDiscountCents: 0, kind: 'contract', effectiveAt: new Date(0) };
  const audit = { findOneBy: vi.fn(), findOne: vi.fn(), insert: vi.fn() };
  audit.insert.mockImplementation(async entry => {
    audit.findOneBy.mockResolvedValueOnce({ ...entry, previousValue: null });
  });
  const rows = { where: () => rows, orderBy: () => rows, limit: () => rows, setLock: () => rows, getMany: () => [] };
  const manager = {
    query: vi.fn(), save: vi.fn(),
    findOne: (type: { name: string }, options: any) => ({
      AppUser: { isActive: true, authProvider: 'workos', externalId: options.where.id === staff.userId ? 'user_Finance' : 'user_Owner' },
      AuthSession: session, Organization: { id: input.organizationId },
      OrganizationMembership: { role: 'OWNER', roles: ['OWNER'] }, PilotContractEvent: terms,
    })[type.name],
    getRepository: (type: { name: string }) => ({
      AuditLog: audit, WorkosRevocation: { findOne: vi.fn() }, Subscription: { createQueryBuilder: () => rows },
    })[type.name],
  };
  const db = { transaction: vi.fn((_isolation, callback) => callback(manager)) };
  const service = new FinanceBindingService(db as any, { get: (name: string) => env[name] } as any, stripe as any);
  const authorize = vi.fn(async () => staff);
  return { env, input, db, stripe, authorize, session, terms, manager, audit, service, remote, item, price, customer,
    preview: () => service.run('preview', input, authorize) };
}

describe('Finance recurring subscription gate', () => {
  it('previews a full-price Scale subscription without inserting a subscription', async () => {
    const f = fixture();
    await expect(f.preview()).resolves.toMatchObject({ status: 'preview', confirmation: expect.stringMatching(/^[a-f0-9]{64}$/),
      monthlyAmountCents: 89900, currency: 'usd', plan: 'professional' });
    expect(f.authorize).toHaveBeenCalledTimes(2);
    expect(f.manager.save).not.toHaveBeenCalled();
    expect(f.audit.insert).toHaveBeenCalledTimes(1);
    expect(f.stripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_Review');
    expect(f.stripe.customers.retrieve).toHaveBeenCalledWith('cus_Review');
  });

  it.each([{ discount: { id: 'di_inherited' } }, { discount: undefined }, { deleted: true },
    { id: 'cus_Other' }, { livemode: true }, { object: 'account' }])
  ('rejects a discounted or unverifiable Stripe customer %# before issuing a preview', async patch => {
    const f = fixture();
    Object.assign(f.customer, patch);
    await expect(f.preview()).rejects.toThrow('Stripe customer');
    expect(f.audit.insert).not.toHaveBeenCalled();
  });

  it.each([{ TROVAN_FINANCE_BINDING_ENABLED: undefined }, { TROVAN_REVENUE_TERMS_ENABLED: 'false' },
    { SELF_SERVE_BILLING_ENABLED: 'true' }, { TROVAN_FINANCE_STRIPE_ACCOUNT_ID: '' },
    { STRIPE_SECRET_KEY: 'rk_live_synthetic' }, { STRIPE_PRICE_SCALE: '' }, { TROVAN_FINANCE_BINDING_ORDER_SHA256: '' }])
  ('rejects missing pins and non-test or unprotected configuration %# before opening a transaction', async patch => {
    const f = fixture();
    Object.assign(f.env, patch);
    await expect(f.preview()).rejects.toThrow();
    expect(f.db.transaction).not.toHaveBeenCalled();
    expect(f.stripe.accounts.retrieve).not.toHaveBeenCalled();
  });

  it('denies support-only Staff, wrong targets, and direct confirmation before provider access', async () => {
    const f = fixture();
    const allowed = f.env.TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS;
    f.env.TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS = 'user_Another';
    await expect(f.preview()).rejects.toThrow('Finance approver');
    f.env.TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS = allowed;
    await expect(f.service.run('confirm', { ...f.input, confirmation: 'a'.repeat(64) }, f.authorize)).rejects.toThrow('Fresh Finance');
    f.input.ownerUserId = randomUUID();
    await expect(f.preview()).rejects.toThrow('not approved');
    expect(f.stripe.accounts.retrieve).not.toHaveBeenCalled();
    expect(f.audit.insert).not.toHaveBeenCalled();
  });

  it('does not expose provider failures or fetch a subscription from the wrong account', async () => {
    const f = fixture();
    f.stripe.accounts.retrieve.mockResolvedValueOnce({ id: 'acct_Other' });
    await expect(f.preview()).rejects.toThrow('could not be verified');
    expect(f.stripe.customers.retrieve).not.toHaveBeenCalled();
    expect(f.stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    f.stripe.subscriptions.retrieve.mockRejectedValueOnce(new Error('raw synthetic provider response'));
    await expect(f.preview()).rejects.toThrow(/^Stripe subscription could not be verified$/);
    f.stripe.customers.retrieve.mockRejectedValueOnce(new Error('raw synthetic provider response'));
    await expect(f.preview()).rejects.toThrow(/^Stripe subscription could not be verified$/);
    expect(f.audit.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['remote', { livemode: true }], ['remote', { id: 'sub_Other' }], ['remote', { customer: 'cus_Other' }],
    ['remote', { status: 'trialing' }], ['remote', { currency: 'eur' }], ['remote', { discounts: ['discount'] }],
    ['remote', { items: { data: [] } }], ['remote', { cancel_at_period_end: true }], ['remote', { on_behalf_of: 'acct_Another' }],
    ['item', { quantity: 2 }], ['item', { current_period_end: 0 }], ['price', { currency: 'eur' }],
    ['price', { id: 'price_Other' }], ['price', { unit_amount: 89899 }], ['price', { type: 'one_time' }],
    ['price', { recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' } }],
    ['price', { recurring: { interval: 'month', interval_count: 1, usage_type: 'metered' } }],
  ] as const)('rejects conflicting %s evidence %# without writing anything', async (part, patch) => {
    const f = fixture();
    Object.assign(f[part], patch);
    await expect(f.preview()).rejects.toThrow('Stripe facts');
    expect(f.audit.insert).not.toHaveBeenCalled();
    expect(f.manager.save).not.toHaveBeenCalled();
  });
});
