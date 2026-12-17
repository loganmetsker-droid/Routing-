import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runStripeAssistedPilotExercise,
  validatePilotPrice,
} from './stripe-assisted-pilot-smoke.mjs';

function price(id, amount) {
  return {
    id,
    active: true,
    livemode: false,
    currency: 'usd',
    unit_amount: amount,
    recurring: { interval: 'month', interval_count: 1 },
  };
}

test('validates the canonical Launch and Scale monthly prices', () => {
  assert.deepEqual(validatePilotPrice(price('launch', 39_900), 39_900, 'Launch'), []);
  assert.ok(
    validatePilotPrice(price('scale', 1_000), 89_900, 'Scale').some((issue) =>
      issue.includes('89900'),
    ),
  );
});

const config = {
  secretKey: 'sk_test_example',
  allowExercise: true,
  launchPriceId: 'price_launch',
  scalePriceId: 'price_scale',
};

function fixtures({ wrongCustomer = false, pendingRefund = false, wrongAllocation = false, paidOnDecline = false,
  livePrice = false, schedulePersisted = true, wrongCharge = false, cleanupFailed = false } = {}) {
  const calls = [];
  let invoice = {
    id: 'in_smoke', livemode: false, customer: wrongCustomer ? 'cus_other' : 'cus_smoke',
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_smoke' } },
    collection_method: 'send_invoice', currency: 'usd', amount_due: 39_900, status: 'draft',
    amount_paid: 0, amount_remaining: 39_900, auto_advance: true,
  };
  let subscription;
  let refunded = false;
  const stripe = {
    prices: {
      retrieve: async (id) => ({ ...price(id, id === 'price_launch' ? 39_900 : 89_900), livemode: livePrice }),
    },
    customers: {
      create: async (input) => {
        assert.equal(input.email, undefined);
        calls.push(['customer.create']);
        return { id: 'cus_smoke', livemode: false, metadata: input.metadata };
      },
      del: async (id) => {
        calls.push(['customer.del', id]);
        return { id, deleted: !cleanupFailed };
      },
    },
    subscriptions: {
      create: async (input) => {
        assert.equal(input.customer, 'cus_smoke');
        assert.equal(input.collection_method, 'send_invoice');
        assert.deepEqual(input.items, [{ price: 'price_launch' }]);
        subscription = { id: 'sub_smoke', livemode: false, customer: input.customer, metadata: input.metadata,
          latest_invoice: 'in_smoke', collection_method: input.collection_method, status: 'active' };
        return subscription;
      },
      update: async (id, input) => {
        assert.equal(id, 'sub_smoke');
        assert.deepEqual(input, { cancel_at_period_end: true });
        calls.push(['subscription.update', id]);
      },
      retrieve: async (id) => {
        assert.equal(id, 'sub_smoke');
        return { ...subscription, cancel_at_period_end: schedulePersisted };
      },
      cancel: async (id) => {
        calls.push(['subscription.cancel', id]);
        return { ...subscription, id, status: 'canceled' };
      },
    },
    invoices: {
      retrieve: async (id) => {
        assert.equal(id, 'in_smoke');
        calls.push(['invoice.read', id, invoice.status]);
        return invoice;
      },
      finalizeInvoice: async (id, options) => {
        assert.equal(id, 'in_smoke');
        assert.deepEqual(options, { auto_advance: false });
        invoice = { ...invoice, status: 'open', auto_advance: false };
        return invoice;
      },
      pay: async (id, input) => {
        assert.equal(id, 'in_smoke');
        assert.equal(input.paid_out_of_band, undefined);
        calls.push(['invoice.pay', id, input.payment_method]);
        if (input.payment_method === 'pm_card_chargeCustomerFail') {
          if (paidOnDecline) invoice = { ...invoice, status: 'paid' };
          const error = new Error('declined');
          error.code = 'card_declined';
          throw error;
        }
        assert.equal(input.payment_method, 'pm_card_visa');
        invoice = { ...invoice, status: 'paid', amount_paid: 39_900, amount_remaining: 0 };
        return invoice;
      },
    },
    paymentMethods: {
      attach: async (id, options) => {
        assert.deepEqual(options, { customer: 'cus_smoke' });
        return { id, type: 'card', livemode: false, customer: options.customer };
      },
    },
    invoicePayments: {
      list: async (input) => {
        assert.deepEqual(input, { invoice: 'in_smoke', status: 'paid', limit: 2 });
        return { has_more: false, data: [{
          id: 'inpay_paid', invoice: wrongAllocation ? 'in_other' : 'in_smoke',
          livemode: false, status: 'paid', amount_paid: 39_900, currency: 'usd',
          payment: { type: 'payment_intent', payment_intent: 'pi_smoke' },
        }] };
      },
    },
    paymentIntents: {
      retrieve: async (id) => {
        assert.equal(id, 'pi_smoke');
        return { id, livemode: false, status: 'succeeded', customer: 'cus_smoke',
          amount_received: 39_900, currency: 'usd', latest_charge: 'ch_smoke' };
      },
    },
    refunds: {
      create: async ({ charge, amount }) => {
        assert.equal(charge, 'ch_smoke');
        assert.equal(amount, 39_900);
        calls.push(['refund.create', charge]);
        refunded = !pendingRefund;
        return { id: 're_smoke', status: refunded ? 'succeeded' : 'pending', charge,
          payment_intent: 'pi_smoke', currency: 'usd', amount };
      },
    },
    charges: {
      retrieve: async (id) => ({ id, livemode: false, payment_intent: 'pi_smoke',
        customer: wrongCharge ? 'cus_other' : 'cus_smoke', currency: 'usd',
        paid: true, captured: true, disputed: false, amount_captured: 39_900,
        refunded, amount_refunded: refunded ? 39_900 : 0 }),
    },
  };
  return { stripe, calls };
}

test('declines, pays, and refunds the same subscription invoice and verifies cancellation', async () => {
  const { stripe, calls } = fixtures();
  const result = await runStripeAssistedPilotExercise(stripe, config);
  assert.equal(result.assistedInvoiceMode, true);
  assert.equal(result.invoiceId, 'in_smoke');
  assert.equal(result.invoicePaymentId, 'inpay_paid');
  assert.equal(result.failedPaymentExercised, true);
  assert.equal(result.periodEndCancellationExercised, true);
  assert.equal(result.refundExercised, true);
  assert.deepEqual(calls, [
    ['customer.create'],
    ['invoice.read', 'in_smoke', 'draft'],
    ['invoice.pay', 'in_smoke', 'pm_card_chargeCustomerFail'],
    ['invoice.read', 'in_smoke', 'open'],
    ['invoice.pay', 'in_smoke', 'pm_card_visa'],
    ['invoice.read', 'in_smoke', 'paid'],
    ['subscription.update', 'sub_smoke'],
    ['refund.create', 'ch_smoke'],
    ['subscription.cancel', 'sub_smoke'],
    ['customer.del', 'cus_smoke'],
  ]);
});

test('wrong invoice ownership or test price mode prevents any payment attempt', async () => {
  for (const [opts, expected] of [[{ wrongCustomer: true }, /does not match the sandbox subscription/],
    [{ livePrice: true }, /price must be in test mode/]]) {
    const { stripe, calls } = fixtures(opts);
    await assert.rejects(runStripeAssistedPilotExercise(stripe, config), expected);
    assert.ok(calls.every(call => call[0] !== 'invoice.pay'));
    if (opts.livePrice) assert.deepEqual(calls, []);
  }
});

test('inconsistent decline, wrong allocation or unpersisted cancellation cannot trigger a refund', async () => {
  for (const [opts, expected] of [
    [{ paidOnDecline: true }, /retain the open balance/],
    [{ wrongAllocation: true }, /one paid allocation/],
    [{ schedulePersisted: false }, /persist period-end cancellation/],
    [{ wrongCharge: true }, /unrefunded scoped capture/],
  ]) {
    const { stripe, calls } = fixtures(opts);
    await assert.rejects(runStripeAssistedPilotExercise(stripe, config), expected);
    assert.ok(calls.every(call => call[0] !== 'refund.create'));
  }
});

test('a pending refund never passes the launch check', async () => {
  const { stripe, calls } = fixtures({ pendingRefund: true });
  await assert.rejects(runStripeAssistedPilotExercise(stripe, config), /completed refund/);
  assert.ok(calls.some(call => call[0] === 'refund.create'));
});

test('a successful refund does not pass if synthetic cleanup is unconfirmed', async () => {
  const { stripe, calls } = fixtures({ cleanupFailed: true });
  await assert.rejects(runStripeAssistedPilotExercise(stripe, config), /cleanup was not confirmed \(customer\)/);
  assert.ok(calls.some(call => call[0] === 'refund.create'));
});

test('refuses live keys and requires explicit test-exercise authorization', async () => {
  const stripe = {};
  await assert.rejects(
    runStripeAssistedPilotExercise(stripe, {
      secretKey: 'sk_live_nope',
      allowExercise: true,
    }),
    /sk_test_/,
  );
  await assert.rejects(
    runStripeAssistedPilotExercise(stripe, {
      secretKey: 'sk_test_example',
      allowExercise: false,
    }),
    /STRIPE_ALLOW_TEST_EXERCISE/,
  );
});
