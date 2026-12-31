import { vi } from 'vitest';
import { SubscriptionsService } from './subscriptions.service';

describe('Trovan staff live billing evidence', () => {
  const customerId = 'cus_pilotA';
  const subscriptionId = 'sub_pilotA';
  const local = { id: 'local-1', organizationId: 'org-1', stripeCustomerId: customerId,
    stripeSubscriptionId: subscriptionId, status: 'active', updatedAt: new Date('2026-09-01') };
  function fixture(invoice: Record<string, unknown> | null, localRows: unknown[] = [local]) {
    const paidAt = Math.floor(Date.now() / 1000) - 30;
    const find = vi.fn(async () => localRows);
    const retrieve = vi.fn(async () => ({ id: subscriptionId, customer: customerId,
      livemode: false, status: 'active' }));
    const list = vi.fn(async () => ({ data: invoice ? [invoice] : [] }));
    type PaymentSource = { type: string; payment_intent?: string; charge?: string; payment_record?: string };
    const invoicePayments = vi.fn(async () => ({ has_more: false, data: [{
      id: 'ip_pilotA', invoice: 'in_latest', amount_paid: 39900, currency: 'usd',
      livemode: false, status: 'paid', created: paidAt - 15,
      status_transitions: { paid_at: paidAt },
      payment: { type: 'payment_intent', payment_intent: 'pi_pilotA' } as PaymentSource,
    }] }));
    const paymentIntents = vi.fn(async (_id: string) => ({ id: 'pi_pilotA', customer: customerId,
      status: 'succeeded', amount_received: 39900, latest_charge: 'ch_pilotA',
      livemode: false, currency: 'usd' }));
    const charges = vi.fn(async (_id: string) => ({ id: 'ch_pilotA', customer: customerId,
      payment_intent: 'pi_pilotA', paid: true, captured: true, status: 'succeeded',
      amount: 39900, amount_captured: 39900, amount_refunded: 0, refunded: false,
      disputed: false, livemode: false, currency: 'usd' }));
    const refunds = vi.fn(async () => ({ has_more: false, data: [] }));
    const service = new SubscriptionsService({ find } as any, {} as any,
      { get: (key: string) => key === 'STRIPE_SECRET_KEY' ? 'sk_test_synthetic' : undefined } as any);
    (service as any).stripe = { subscriptions: { retrieve }, invoices: { list },
      invoicePayments: { list: invoicePayments }, paymentIntents: { retrieve: paymentIntents },
      charges: { retrieve: charges }, refunds: { list: refunds } };
    return { service, find, retrieve, list, invoicePayments, paymentIntents, charges, refunds };
  }
  const invoice = (status: string, dueDate: number | null = null) => ({
    id: 'in_latest', customer: customerId,
    parent: { type: 'subscription_details', subscription_details: { subscription: subscriptionId } },
    status, livemode: false, created: Math.floor(Date.now() / 1000) - 60, due_date: dueDate,
    total: 39900, amount_paid: status === 'paid' ? 39900 : 0,
    amount_due: 39900, amount_remaining: status === 'paid' ? 0 : 39900, currency: 'usd',
    paid_out_of_band: false, starting_balance: 0,
    pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
  });

  function statusFixture() {
    const f = fixture(null);
    const now = new Date();
    const due = Math.floor(now.getTime() / 1000) - 86400;
    const open = { ...invoice('open', due), id: 'in_overdue', created: due - 75 * 86400 };
    const paid = { ...invoice('paid'), id: 'in_latest' };
    const list = vi.fn(async (query: { status: string }) => ({
      has_more: false, data: query.status === 'paid' ? [paid] : [open],
    }));
    (f.service as any).stripe.invoices.list = list;
    (f.service as any).configService.get = (key: string) => ({
      STRIPE_SECRET_KEY: 'sk_test_synthetic', TROVAN_INVOICE_STATUS_ENABLED: 'true',
    } as Record<string, string>)[key];
    return { ...f, now, open, paid, statusList: list };
  }

  it('counts the same company as paid and past due using two different bound invoices', async () => {
    const f = statusFixture();
    await expect(f.service.getStaffInvoiceStatus(f.now, ['org-1', 'org-unbound'])).resolves.toMatchObject({
      state: 'available', mode: 'test', paidCompanies: 1, pastDueCompanies: 1, unverifiedCompanies: 1,
      companies: [
        { organizationId: 'org-1', paid: { state: 'verified', invoiceId: 'in_latest', amountCents: 39900 },
          pastDue: { state: 'verified', invoiceId: 'in_overdue', amountCents: 39900 } },
        { organizationId: 'org-unbound', paid: { state: 'unverified' }, pastDue: { state: 'unverified' } },
      ],
    });
    expect(f.statusList).toHaveBeenCalledTimes(2);
  });

  it('preserves independently verified overdue evidence if the paid history is incomplete', async () => {
    const f = statusFixture();
    f.statusList.mockResolvedValueOnce({ has_more: true, data: [f.paid] });
    await expect(f.service.getStaffInvoiceStatus(f.now, ['org-1'])).resolves.toMatchObject({
      paidCompanies: 0, pastDueCompanies: 1, unverifiedCompanies: 1,
      companies: [{ paid: { state: 'unverified' }, pastDue: { state: 'verified' } }],
    });
    expect(f.invoicePayments).not.toHaveBeenCalled();
  });

  it('does not attribute a Stripe subscription shared across organizations or query Stripe while disabled', async () => {
    const dup = statusFixture();
    dup.find.mockResolvedValueOnce([local, { ...local, organizationId: 'org-other' }]);
    await expect(dup.service.getStaffInvoiceStatus(dup.now, ['org-1'])).resolves.toMatchObject({
      unverifiedCompanies: 1, paidCompanies: 0, pastDueCompanies: 0,
    });
    expect(dup.retrieve).not.toHaveBeenCalled();
    const disabled = fixture(null);
    await expect(disabled.service.getStaffInvoiceStatus(new Date(), ['org-1'])).resolves.toMatchObject({
      state: 'unavailable', reason: 'invoice_status_disabled',
    });
    expect(disabled.find).not.toHaveBeenCalled();
  });

  it('does not classify an open invoice without a due date or a foreign invoice as past due', async () => {
    const noDate = statusFixture();
    noDate.statusList.mockResolvedValueOnce({ has_more: false, data: [] })
      .mockResolvedValueOnce({ has_more: false, data: [{ ...noDate.open, due_date: null } as any] });
    await expect(noDate.service.getStaffInvoiceStatus(noDate.now, ['org-1'])).resolves.toMatchObject({
      companies: [{ paid: { state: 'not_found' }, pastDue: { state: 'unverified' } }],
    });
    const foreign = statusFixture();
    foreign.statusList.mockResolvedValueOnce({ has_more: false, data: [foreign.paid] })
      .mockResolvedValueOnce({ has_more: false, data: [{ ...foreign.open, customer: 'cus_other' }] });
    await expect(foreign.service.getStaffInvoiceStatus(foreign.now, ['org-1'])).resolves.toMatchObject({
      companies: [{ paid: { state: 'verified', invoiceId: 'in_latest' }, pastDue: { state: 'unverified' } }],
    });
  });

  it('rejects a contradictory invoice ID and verifies only the current outstanding balance', async () => {
    const sameId = statusFixture();
    sameId.statusList.mockResolvedValueOnce({ has_more: false, data: [sameId.paid] })
      .mockResolvedValueOnce({ has_more: false, data: [{ ...sameId.open, id: sameId.paid.id }] });
    await expect(sameId.service.getStaffInvoiceStatus(sameId.now, ['org-1'])).resolves.toMatchObject({
      paidCompanies: 0, pastDueCompanies: 0, unverifiedCompanies: 1,
    });
    const partial = statusFixture();
    partial.statusList.mockResolvedValueOnce({ has_more: false, data: [] })
      .mockResolvedValueOnce({ has_more: false, data: [{ ...partial.open, amount_paid: 20100, amount_remaining: 19800 }] });
    await expect(partial.service.getStaffInvoiceStatus(partial.now, ['org-1'])).resolves.toMatchObject({
      companies: [{ paid: { state: 'not_found' }, pastDue: { state: 'verified', amountCents: 19800 } }],
    });
  });

  it('reports paid only from a current, bound Stripe invoice—not local active status', async () => {
    const f = fixture(invoice('paid'));
    await expect(f.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'paid', source: 'stripe_live', invoiceId: 'in_latest', amountPaid: 39900,
    });
    expect(f.list).toHaveBeenCalledWith({ subscription: subscriptionId, limit: 1 });
    expect(f.invoicePayments).toHaveBeenCalledWith({ invoice: 'in_latest', limit: 6 });
    expect(f.refunds).toHaveBeenCalledWith({ charge: 'ch_pilotA', limit: 100 });
  });

  it('does not apply a later receipt to a prior invoice snapshot', async () => {
    const f = statusFixture();
    const beforePayment = new Date(f.now.getTime() - 40_000);
    const facts = await f.service.getStaffInvoiceStatus(beforePayment, ['org-1']);
    expect(facts).toMatchObject({ state: 'available', paidCompanies: 0, pastDueCompanies: 1,
      companies: [{ paid: { state: 'unverified' }, pastDue: { state: 'verified' } }] });
  });

  it('withholds Paid for a receipt predating its own creation', async () => {
    const f = fixture(invoice('paid'));
    const page = await f.invoicePayments();
    page.data[0].created = page.data[0].status_transitions.paid_at + 1;
    f.invoicePayments.mockResolvedValue(page);
    await expect(f.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
  });

  it.each([{ amount_captured: 39901 }, { amount: 39901, amount_captured: 39901 }, { refunded: undefined }])(
    'withholds Paid on contradictory or incomplete charge evidence %o', async (change) => {
      const f = fixture(invoice('paid'));
      f.charges.mockResolvedValue({ ...await f.charges('ch_pilotA'), ...change });
      await expect(f.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
        state: 'unknown', source: 'payment_unverified',
      });
    },
  );

  it('does not call an invoice paid when Stripe has no matching cash payment', async () => {
    const absent = fixture(invoice('paid'));
    absent.invoicePayments.mockResolvedValueOnce({ has_more: false, data: [] });
    await expect(absent.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    const mismatched = fixture(invoice('paid'));
    mismatched.invoicePayments.mockResolvedValueOnce({ has_more: false, data: [{
      id: 'ip_wrong', invoice: 'in_other', amount_paid: 39900, currency: 'usd',
      livemode: false, status: 'paid', created: Math.floor(Date.now() / 1000) - 45,
      status_transitions: { paid_at: Math.floor(Date.now() / 1000) },
      payment: { type: 'payment_intent', payment_intent: 'pi_pilotA' },
    }] });
    await expect(mismatched.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    expect(mismatched.paymentIntents).not.toHaveBeenCalled();
  });

  it('accepts two distinct cash installments only when their invoice allocations add to the paid total', async () => {
    const f = fixture(invoice('paid'));
    const payment = (suffix: string, amount: number) => ({
      id: `ip_${suffix}`, invoice: 'in_latest', amount_paid: amount, currency: 'usd',
      livemode: false, status: 'paid', created: Math.floor(Date.now() / 1000) - 45,
      status_transitions: { paid_at: Math.floor(Date.now() / 1000) - 30 },
      payment: { type: 'payment_intent', payment_intent: `pi_${suffix}` },
    });
    f.invoicePayments.mockResolvedValueOnce({ has_more: false, data: [payment('a', 20000), payment('b', 19900)] });
    f.paymentIntents.mockImplementation(async (id: string) => ({ id, customer: customerId,
      status: 'succeeded', amount_received: id === 'pi_a' ? 20000 : 19900,
      latest_charge: id === 'pi_a' ? 'ch_a' : 'ch_b', livemode: false, currency: 'usd' }));
    f.charges.mockImplementation(async (id: string) => ({ id, customer: customerId,
      payment_intent: id === 'ch_a' ? 'pi_a' : 'pi_b', paid: true, captured: true,
      status: 'succeeded', amount: id === 'ch_a' ? 20000 : 19900,
      amount_captured: id === 'ch_a' ? 20000 : 19900,
      amount_refunded: 0, refunded: false, disputed: false, livemode: false, currency: 'usd' }));
    await expect(f.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'paid' });

    const short = fixture(invoice('paid'));
    short.invoicePayments.mockResolvedValueOnce({ has_more: false, data: [payment('a', 20000)] });
    await expect(short.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
  });

  it('accepts a matched direct charge but rejects duplicate charge evidence', async () => {
    const direct = fixture(invoice('paid'));
    direct.invoicePayments.mockResolvedValueOnce({ has_more: false, data: [{
      id: 'ip_direct', invoice: 'in_latest', amount_paid: 39900, currency: 'usd',
      livemode: false, status: 'paid', created: Math.floor(Date.now() / 1000) - 45,
      status_transitions: { paid_at: Math.floor(Date.now() / 1000) - 30 },
      payment: { type: 'charge', charge: 'ch_pilotA' },
    }] });
    direct.charges.mockResolvedValueOnce({ id: 'ch_pilotA', customer: customerId,
      payment_intent: null, paid: true, captured: true, status: 'succeeded',
      amount: 39900, amount_captured: 39900, amount_refunded: 0, refunded: false,
      disputed: false, livemode: false, currency: 'usd' });
    await expect(direct.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'paid' });
    expect(direct.paymentIntents).not.toHaveBeenCalled();

    const duplicate = fixture(invoice('paid'));
    duplicate.invoicePayments.mockResolvedValueOnce({ has_more: false, data: [
      { id: 'ip_1', invoice: 'in_latest', amount_paid: 20000, currency: 'usd', livemode: false,
        status: 'paid', created: Math.floor(Date.now() / 1000) - 45,
        status_transitions: { paid_at: Math.floor(Date.now() / 1000) - 30 },
        payment: { type: 'charge', charge: 'ch_pilotA' } },
      { id: 'ip_2', invoice: 'in_latest', amount_paid: 19900, currency: 'usd', livemode: false,
        status: 'paid', created: Math.floor(Date.now() / 1000) - 45,
        status_transitions: { paid_at: Math.floor(Date.now() / 1000) - 30 },
        payment: { type: 'charge', charge: 'ch_pilotA' } },
    ] });
    duplicate.charges.mockResolvedValue({ id: 'ch_pilotA', customer: customerId,
      payment_intent: null, paid: true, captured: true, status: 'succeeded',
      amount: 39900, amount_captured: 39900, amount_refunded: 0, refunded: false,
      disputed: false, livemode: false, currency: 'usd' });
    await expect(duplicate.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
  });

  it('rejects unsupported payment records and charge or customer mismatch', async () => {
    const recorded = fixture(invoice('paid'));
    recorded.invoicePayments.mockResolvedValueOnce({ has_more: false, data: [{
      id: 'ip_external', invoice: 'in_latest', amount_paid: 39900, currency: 'usd',
      livemode: false, status: 'paid', created: Math.floor(Date.now() / 1000) - 45,
      status_transitions: { paid_at: Math.floor(Date.now() / 1000) - 30 },
      payment: { type: 'payment_record', payment_record: 'pr_external' },
    }] });
    await expect(recorded.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    expect(recorded.charges).not.toHaveBeenCalled();
    const otherCustomer = fixture(invoice('paid'));
    otherCustomer.charges.mockResolvedValueOnce({ id: 'ch_pilotA', customer: 'cus_other',
      payment_intent: 'pi_pilotA', paid: true, captured: true, status: 'succeeded',
      amount: 39900, amount_captured: 39900, amount_refunded: 0, refunded: false,
      disputed: false, livemode: false, currency: 'usd' });
    await expect(otherCustomer.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    expect(otherCustomer.refunds).not.toHaveBeenCalled();
  });

  it('does not treat credit, manual paid status, or an incomplete payment as collected cash', async () => {
    for (const change of [
      { paid_out_of_band: true },
      { starting_balance: -1000, amount_due: 38900, amount_paid: 38900 },
      { pre_payment_credit_notes_amount: 1000, amount_due: 38900, amount_paid: 38900 },
    ]) {
      const f = fixture({ ...invoice('paid'), ...change });
      await expect(f.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
        state: 'unknown', source: 'payment_unverified',
      });
      expect(f.invoicePayments).not.toHaveBeenCalled();
    }
    const pending = fixture(invoice('paid'));
    pending.paymentIntents.mockResolvedValueOnce({ id: 'pi_pilotA', customer: customerId,
      status: 'processing', amount_received: 0, latest_charge: 'ch_pilotA',
      livemode: false, currency: 'usd' });
    await expect(pending.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
  });

  it('does not call a refunded or refund-pending payment paid', async () => {
    const refunded = fixture(invoice('paid'));
    refunded.charges.mockResolvedValueOnce({ id: 'ch_pilotA', customer: customerId,
      payment_intent: 'pi_pilotA', paid: true, captured: true, status: 'succeeded',
      amount: 39900, amount_captured: 39900, amount_refunded: 5000, refunded: false,
      disputed: false, livemode: false, currency: 'usd' });
    await expect(refunded.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    const pending = fixture(invoice('paid'));
    pending.refunds.mockResolvedValueOnce({ has_more: false, data: [{ status: 'pending', amount: 5000 }] });
    await expect(pending.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    const disputed = fixture(invoice('paid'));
    disputed.charges.mockResolvedValueOnce({ id: 'ch_pilotA', customer: customerId,
      payment_intent: 'pi_pilotA', paid: true, captured: true, status: 'succeeded',
      amount: 39900, amount_captured: 39900, amount_refunded: 0, refunded: false,
      disputed: true, livemode: false, currency: 'usd' });
    await expect(disputed.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    const undercaptured = fixture(invoice('paid'));
    undercaptured.charges.mockResolvedValueOnce({ id: 'ch_pilotA', customer: customerId,
      payment_intent: 'pi_pilotA', paid: true, captured: true, status: 'succeeded',
      amount: 39900, amount_captured: 35000, amount_refunded: 0, refunded: false,
      disputed: false, livemode: false, currency: 'usd' });
    await expect(undercaptured.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
  });

  it('fails closed on incomplete pagination or an unavailable payment provider', async () => {
    const more = fixture(invoice('paid'));
    more.invoicePayments.mockResolvedValueOnce({ has_more: true, data: [] });
    await expect(more.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'payment_unverified',
    });
    const unavailable = fixture(invoice('paid'));
    unavailable.invoicePayments.mockRejectedValueOnce(new Error('Stripe payment API unavailable'));
    await expect(unavailable.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'provider_unavailable',
    });
  });

  it('distinguishes unpaid open invoices from overdue ones', async () => {
    const future = fixture(invoice('open', Math.floor(Date.now() / 1000) + 86400));
    await expect(future.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'unpaid' });
    const overdue = fixture(invoice('open', Math.floor(Date.now() / 1000) - 86400));
    await expect(overdue.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'past_due' });
  });

  it('does not report paid for an invoice tied to another subscription of the same customer', async () => {
    const wrong = fixture({ ...invoice('paid'), parent: {
      type: 'subscription_details', subscription_details: { subscription: 'sub_other' },
    } });
    await expect(wrong.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'binding_mismatch', invoiceId: null,
    });
  });

  it('does not report paid when the invoice subscription reference is absent', async () => {
    const missing = fixture({ ...invoice('paid'), parent: null });
    await expect(missing.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'binding_mismatch', invoiceId: null,
    });
  });

  it('does not accept a standalone invoice with a stray legacy subscription field', async () => {
    const standalone = fixture({ ...invoice('paid'), subscription: subscriptionId,
      parent: { type: 'quote_details', quote_details: { quote: 'qt_other' } } });
    await expect(standalone.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({
      state: 'unknown', source: 'binding_mismatch', invoiceId: null,
    });
  });

  it('returns unknown for missing or ambiguous bindings, a zero-value invoice, and Stripe failure', async () => {
    const absent = fixture(null, []);
    await expect(absent.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'unknown', source: 'no_binding' });
    expect(absent.retrieve).not.toHaveBeenCalled();
    const ambiguous = fixture(null, [local, { ...local, id: 'local-2' }]);
    await expect(ambiguous.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'unknown', source: 'ambiguous_binding' });
    const free = fixture({ ...invoice('paid'), total: 0, amount_paid: 0 });
    await expect(free.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'unknown' });
    const failed = fixture(invoice('paid'));
    failed.retrieve.mockRejectedValueOnce(new Error('Stripe offline'));
    await expect(failed.service.getStaffBillingEvidence('org-1')).resolves.toMatchObject({ state: 'unknown', source: 'provider_unavailable' });
  });
});
