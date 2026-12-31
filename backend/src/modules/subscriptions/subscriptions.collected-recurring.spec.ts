import { ConfigService } from '@nestjs/config';
import { vi } from 'vitest';
import { SubscriptionsService } from './subscriptions.service';

const asOf = new Date('2026-11-12T12:00:00.000Z');
const paidAt = Math.floor(asOf.getTime() / 1000) - 86_400;
const binding = { organizationId: 'customer-1', stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' };
const payment = {
  id: 'inpay_1', invoice: 'in_1', status: 'paid', currency: 'usd', livemode: false,
  created: paidAt - 60 * 86_400, amount_paid: 10_800,
  status_transitions: { paid_at: paidAt },
  payment: { type: 'payment_intent', payment_intent: 'pi_1' },
};
const invoice = {
  id: 'in_1', customer: 'cus_1', currency: 'usd', livemode: false,
  parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } },
  status: 'paid', total: 10_800, total_excluding_tax: 10_000, amount_due: 10_800,
  amount_paid: 10_800, amount_remaining: 0, starting_balance: 0,
  pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
  shipping_cost: null, on_behalf_of: null, total_pretax_credit_amounts: [],
};
const line = {
  id: 'il_1', invoice: 'in_1', currency: 'usd', livemode: false,
  parent: { type: 'subscription_item_details', subscription_item_details: {
    subscription: 'sub_1', proration: false,
  } },
  amount: 10_000,
  pricing: { price_details: { price: 'price_1' } },
  pretax_credit_amounts: [],
};
const price = { id: 'price_1', livemode: false, currency: 'usd', type: 'recurring',
  recurring: { usage_type: 'licensed', interval: 'month' } };
const intent = {
  id: 'pi_1', status: 'succeeded', livemode: false, currency: 'usd', customer: 'cus_1',
  amount_received: 10_800, latest_charge: 'ch_1',
};
const charge = {
  id: 'ch_1', status: 'succeeded', paid: true, captured: true, livemode: false,
  currency: 'usd', customer: 'cus_1', payment_intent: 'pi_1', amount: 10_800,
  amount_captured: 10_800, amount_refunded: 0, refunded: false, disputed: false,
};

function fixture(overrides: {
  enabled?: boolean; bindings?: object[]; payment?: object; invoice?: object; line?: object;
  globalPayments?: object[]; globalRefunds?: object[]; charge?: object; chargeRefunds?: object[];
} = {}) {
  const currentPayment = { ...payment, ...overrides.payment };
  const currentInvoice = { ...invoice, ...overrides.invoice };
  const currentLine = { ...line, ...overrides.line };
  const stripe = {
    invoicePayments: { list: vi.fn(async (params: { invoice?: string }) => ({
      data: params.invoice ? [currentPayment] : (overrides.globalPayments ?? [currentPayment]),
      has_more: false,
    })) },
    invoices: {
      retrieve: vi.fn(async () => currentInvoice),
      listLineItems: vi.fn(async () => ({ data: [currentLine], has_more: false })),
    },
    paymentIntents: { retrieve: vi.fn(async () => intent) },
    charges: { retrieve: vi.fn(async () => ({ ...charge, ...overrides.charge })) },
    prices: { retrieve: vi.fn(async () => price) },
    refunds: { list: vi.fn(async (params: { charge?: string }) => ({
      data: params.charge ? (overrides.chargeRefunds ?? []) : (overrides.globalRefunds ?? []), has_more: false,
    })) },
  };
  const repo = { find: vi.fn(async () => overrides.bindings ?? [binding]) };
  const config = { get: (key: string) => ({ STRIPE_SECRET_KEY: 'sk_test_synthetic',
    TROVAN_COLLECTED_RECURRING_ENABLED: overrides.enabled === false ? 'false' : 'true' })[key] } as ConfigService;
  const service = new SubscriptionsService(repo as any, {} as any, config);
  (service as any).stripe = stripe;
  return { service, stripe, repo };
}

describe('staff collected recurring Stripe reconciliation', () => {
  const since = asOf.getTime() / 1000 - 30 * 86400;
  it('cannot use a single 10800-cent capture to back two 10800-cent invoices', async () => {
    const { service, stripe } = fixture();
    const other = { ...payment, id: 'inpay_2', invoice: 'in_2' };
    stripe.invoicePayments.list.mockImplementation(async ({ invoice }) => ({
      data: invoice ? [invoice === 'in_1' ? payment : other] : [payment, other], has_more: false,
    }));
    (stripe.invoices.retrieve as any).mockImplementation(async (id: string) => ({ ...invoice, id }));
    (stripe.invoices.listLineItems as any).mockImplementation(async (id: string) => ({
      data: [{ ...line, invoice: id, id: 'il_' + id }], has_more: false,
    }));
    expect(await service.getStaffCollectedRecurring(asOf, 'operator-1')).toMatchObject({ state: 'unavailable' });
  });
  it('requires agreement between the paid-at on global and invoice payment records', async () => {
    const { service } = fixture({ payment: { status_transitions: { paid_at: since - 1 } }, globalPayments: [payment] });
    expect(await service.getStaffCollectedRecurring(asOf, 'operator-1')).toMatchObject({ state: 'unavailable' });
  });
  it('requires agreement on the underlying payment reference', async () => {
    const { service } = fixture({
      globalPayments: [{ ...payment, payment: { type: 'payment_intent', payment_intent: 'pi_other' } }],
    });
    expect(await service.getStaffCollectedRecurring(asOf, 'operator-1')).toMatchObject({ state: 'unavailable' });
  });
  it.each(['line', 'charge refunds', 'invoice payments'])('requires explicit pagination completeness on %s', async key => {
    const { service, stripe } = fixture();
    if (key === 'line') stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [line] } as any);
    if (key === 'charge refunds') stripe.refunds.list
      .mockResolvedValueOnce({ has_more: false, data: [] }).mockResolvedValueOnce({ data: [] } as any);
    if (key === 'invoice payments') stripe.invoicePayments.list
      .mockResolvedValueOnce({ has_more: false, data: [payment] }).mockResolvedValueOnce({ data: [payment] } as any);
    expect(await service.getStaffCollectedRecurring(asOf, 'operator-1')).toMatchObject({ state: 'unavailable' });
  });

  it('rejects conflicting scoped refund amounts even for the same refund ID', async () => {
    const refund = { id: 're_1', charge: 'ch_1', payment_intent: 'pi_1', status: 'succeeded',
      amount: 10_800, currency: 'usd', created: paidAt + 3600 };
    const { service } = fixture({ charge: { amount_refunded: 10_800, refunded: true },
      globalRefunds: [refund], chargeRefunds: [{ ...refund, amount: 500 }] });
    expect(await service.getStaffCollectedRecurring(asOf, 'operator-1')).toMatchObject({ state: 'unavailable' });
  });
  it.each([{ amount_captured: 10801 }, { amount: 10801, amount_captured: 10801 }, { refunded: undefined }])(
    'withholds net cash on contradictory or incomplete charge evidence %o', async (charge) => {
      const { service } = fixture({ charge });
      await expect(service.getStaffCollectedRecurring(asOf, 'staff')).resolves.toEqual({
        state: 'unavailable', reason: 'payment_evidence_review_required',
      });
    },
  );

  it('does not query Stripe when disabled', async () => {
    const { service, stripe } = fixture({ enabled: false });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable', reason: 'collections_source_disabled',
    });
    expect(stripe.invoicePayments.list).not.toHaveBeenCalled();
  });

  it('counts a late-paid historic recurring invoice in the 30-day window, net of tax', async () => {
    const { service, stripe } = fixture();
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toEqual({
      state: 'available', source: 'verified_stripe_invoice_payments', amountCents: 10_000,
      windowStart: '2026-10-13T12:00:00.000Z', windowEnd: asOf.toISOString(), mode: 'test',
    });
    expect(stripe.invoicePayments.list).toHaveBeenCalledWith({ status: 'paid', limit: 100 });
    expect(stripe.invoicePayments.list).toHaveBeenCalledWith({ invoice: 'in_1', limit: 6 });
  });

  it('returns a genuine zero only after complete empty provider scans', async () => {
    const { service, stripe } = fixture({ globalPayments: [] });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'available', amountCents: 0,
    });
    expect(stripe.refunds.list).toHaveBeenCalledWith({ limit: 100 });
  });

  it('nets a verified full refund of this window’s recurring payment to zero', async () => {
    const refund = { id: 're_1', charge: 'ch_1', payment_intent: 'pi_1',
      status: 'succeeded', amount: 10_800, currency: 'usd', created: paidAt + 3600 };
    const { service } = fixture({ globalRefunds: [refund], chargeRefunds: [refund],
      charge: { amount_refunded: 10_800, refunded: true } });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'available', amountCents: 0,
    });
  });

  it('subtracts a verified full refund in this window even when payment was older', async () => {
    const oldPaidAt = paidAt - 31 * 86_400;
    const refund = { id: 're_1', charge: 'ch_1', payment_intent: 'pi_1',
      status: 'succeeded', amount: 10_800, currency: 'usd', created: paidAt + 3600 };
    const { service } = fixture({
      payment: { created: oldPaidAt - 100, status_transitions: { paid_at: oldPaidAt } },
      globalRefunds: [refund], chargeRefunds: [refund],
      charge: { amount_refunded: 10_800, refunded: true },
    });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'available', amountCents: -10_000,
    });
  });

  it.each([
    ['partial', { amount: 5_000 }],
    ['wrong charge', { charge: 'ch_other' }],
    ['wrong payment intent', { payment_intent: 'pi_other' }],
    ['pending', { status: 'pending' }],
  ] as const)('keeps %s refunds unavailable', async (_label, changed) => {
    const refund = { id: 're_1', charge: 'ch_1', payment_intent: 'pi_1',
      status: 'succeeded', amount: 10_800, currency: 'usd', created: paidAt + 3600, ...changed };
    const { service } = fixture({ globalRefunds: [refund], chargeRefunds: [refund],
      charge: { amount_refunded: 10_800, refunded: true } });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable',
    });
  });

  it('does not allocate two partial refunds as one full recurring reversal', async () => {
    const first = { id: 're_1', charge: 'ch_1', payment_intent: 'pi_1',
      status: 'succeeded', amount: 5_000, currency: 'usd', created: paidAt + 3600 };
    const second = { ...first, id: 're_2', amount: 5_800, created: paidAt + 7200 };
    const { service } = fixture({ globalRefunds: [first, second], chargeRefunds: [first, second],
      charge: { amount_refunded: 10_800, refunded: true } });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable',
    });
  });

  it('requires the charge-scoped refund page to corroborate the global refund', async () => {
    const refund = { id: 're_1', charge: 'ch_1', payment_intent: 'pi_1',
      status: 'succeeded', amount: 10_800, currency: 'usd', created: paidAt + 3600 };
    const { service } = fixture({ globalRefunds: [refund], chargeRefunds: [{ ...refund, id: 're_other' }],
      charge: { amount_refunded: 10_800, refunded: true } });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable', reason: 'payment_evidence_review_required',
    });
  });

  it('does not guess where a successful unrelated refund belongs', async () => {
    const { service } = fixture({ globalRefunds: [{ id: 're_external', charge: 'ch_external',
      payment_intent: 'pi_external', status: 'succeeded', amount: 10_800,
      currency: 'usd', created: paidAt + 3600 }] });
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable', reason: 'refund_attribution_pending',
    });
  });

  it.each([
    ['unknown binding', { bindings: [] }],
    ['another customer', { invoice: { customer: 'cus_other' } }],
    ['one-time invoice line', { line: { parent: { type: 'invoice_item_details' } } }],
    ['proration', { line: { parent: { type: 'subscription_item_details', subscription_item_details: {
      subscription: 'sub_1', proration: true,
    } } } }],
    ['balance credit', { invoice: { starting_balance: -100 } }],
    ['mixed currency', { payment: { currency: 'eur' } }],
    ['partial payment', { payment: { amount_paid: 5_000 } }],
    ['future payment', { payment: { status_transitions: { paid_at: paidAt + 3 * 86_400 } } }],
    ['operator-owned subscription', { bindings: [{ ...binding, organizationId: 'operator-1' }] }],
    ['one Stripe customer bound to two tenants', { bindings: [binding, {
      ...binding, organizationId: 'customer-2', stripeSubscriptionId: 'sub_2',
    }] }],
    ['verified refund requiring allocation', { globalRefunds: [{ id: 're_1', status: 'succeeded' }] }],
  ] as const)('fails closed for %s', async (_label, overrides) => {
    const { service } = fixture(overrides as any);
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable',
    });
  });

  it('does not show a partial number on truncated history or provider errors', async () => {
    const { service, stripe } = fixture();
    stripe.invoicePayments.list.mockImplementationOnce(async () => ({ data: [payment], has_more: true }));
    stripe.invoicePayments.list.mockImplementationOnce(async () => ({ data: [], has_more: true }));
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable', reason: 'incomplete_stripe_history',
    });
    stripe.invoicePayments.list.mockRejectedValueOnce(new Error('synthetic Stripe outage'));
    await expect(service.getStaffCollectedRecurring(asOf, 'operator-1')).resolves.toMatchObject({
      state: 'unavailable', reason: 'stripe_unavailable',
    });
  });
});
