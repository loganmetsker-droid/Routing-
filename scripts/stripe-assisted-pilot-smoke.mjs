import Stripe from 'stripe';
import { randomUUID } from 'node:crypto';

const launchAmount = 39_900;
const stripeId = (ref) => typeof ref === 'string' ? ref : ref?.id;
const isId = (value, prefix) => typeof value === 'string' && value.startsWith(prefix) &&
  value.length > prefix.length && /^[A-Za-z0-9_]+$/.test(value);

export function validatePilotPrice(price, expectedAmount, label) {
  const issues = [];
  if (!price?.active) issues.push(`${label} price is not active`);
  if (price?.livemode !== false) issues.push(`${label} price must be in test mode`);
  if (price?.currency !== 'usd') issues.push(`${label} price must use USD`);
  if (price?.unit_amount !== expectedAmount) {
    issues.push(`${label} price must be ${expectedAmount} cents`);
  }
  if (price?.recurring?.interval !== 'month' || price?.recurring?.interval_count !== 1) {
    issues.push(`${label} price must recur monthly`);
  }
  return issues;
}

export async function runStripeAssistedPilotExercise(stripe, config) {
  if (!String(config.secretKey || '').startsWith('sk_test_')) {
    throw new Error('Stripe launch exercise requires an sk_test_ key');
  }
  if (config.allowExercise !== true) {
    throw new Error('STRIPE_ALLOW_TEST_EXERCISE=true is required');
  }
  if (!isId(config.launchPriceId, 'price_') || !isId(config.scalePriceId, 'price_') ||
      config.launchPriceId === config.scalePriceId) throw new Error('Distinct Stripe test price IDs are required');

  const launchPrice = await stripe.prices.retrieve(config.launchPriceId);
  const scalePrice = await stripe.prices.retrieve(config.scalePriceId);
  const priceIssues = [
    ...validatePilotPrice(launchPrice, launchAmount, 'Launch'),
    ...validatePilotPrice(scalePrice, 89_900, 'Scale'),
  ];
  if (priceIssues.length) throw new Error(priceIssues.join('; '));

  if (launchPrice.id !== config.launchPriceId || scalePrice.id !== config.scalePriceId) {
    throw new Error('Stripe returned unexpected pilot price identifiers');
  }

  const marker = `trovan-launch-smoke-${randomUUID()}`;
  let customerId = null;
  let subscriptionId = null;
  let primaryFailure;
  try {
    const customer = await stripe.customers.create({
      name: 'Trovan assisted-pilot staging exercise',
      metadata: { trovanLaunchSmoke: marker },
    });
    if (customer.livemode !== false || !isId(customer.id, 'cus_') || customer.metadata?.trovanLaunchSmoke !== marker) {
      throw new Error('Stripe did not return the newly created sandbox customer');
    }
    customerId = customer.id;

    const subscription = await stripe.subscriptions.create({
      customer: customer.id,
      items: [{ price: config.launchPriceId }],
      collection_method: 'send_invoice',
      days_until_due: 30,
      automatic_tax: { enabled: false },
      payment_settings: { payment_method_types: ['card'] },
      metadata: {
        trovanLaunchSmoke: marker,
        billingMode: 'assisted_pilot',
      },
    });
    if (subscription.livemode !== false || !isId(subscription.id, 'sub_') ||
        stripeId(subscription.customer) !== customerId || subscription.metadata?.trovanLaunchSmoke !== marker) {
      throw new Error('Stripe did not return the scoped sandbox subscription');
    }
    subscriptionId = subscription.id;
    if (subscription.collection_method !== 'send_invoice') {
      throw new Error('assisted subscription was not created in send_invoice mode');
    }

    const invoiceId = stripeId(subscription.latest_invoice);
    if (!isId(invoiceId, 'in_')) throw new Error('The assisted subscription did not return a first invoice');
    const isScopedInvoice = invoice =>
      invoice?.livemode === false && invoice.id === invoiceId && stripeId(invoice.customer) === customerId &&
      invoice.parent?.type === 'subscription_details' &&
      stripeId(invoice.parent.subscription_details?.subscription) === subscriptionId &&
      invoice.collection_method === 'send_invoice' && invoice.currency === 'usd' &&
      invoice.amount_due === launchAmount;
    let invoice = await stripe.invoices.retrieve(invoiceId);
    if (!isScopedInvoice(invoice)) throw new Error('Stripe first invoice does not match the sandbox subscription');
    if (invoice.status === 'draft') {
      invoice = await stripe.invoices.finalizeInvoice(invoiceId, { auto_advance: false });
    } else if (invoice.status === 'open' && invoice.auto_advance !== false) {
      invoice = await stripe.invoices.update(invoiceId, { auto_advance: false });
    }
    const isUnpaid = value => isScopedInvoice(value) && value.status === 'open' &&
      value.auto_advance === false && value.amount_paid === 0 && value.amount_remaining === launchAmount;
    if (!isUnpaid(invoice)) throw new Error('Stripe first invoice did not open as a manually collectible balance');

    async function attachTestCard(fixtureId) {
      const method = await stripe.paymentMethods.attach(fixtureId, { customer: customerId });
      if (method.livemode !== false || !isId(method.id, 'pm_') || stripeId(method.customer) !== customerId || method.type !== 'card') {
        throw new Error('Stripe did not attach a sandbox card to the exercise customer');
      }
      return method.id;
    }

    const failedMethodId = await attachTestCard('pm_card_chargeCustomerFail');
    let declined = false;
    try {
      await stripe.invoices.pay(invoiceId, { payment_method: failedMethodId });
    } catch (error) {
      const code = error?.code || error?.raw?.code;
      declined = code === 'card_declined';
    }
    if (!declined) throw new Error('Stripe did not decline the first invoice payment attempt');
    if (!isUnpaid(await stripe.invoices.retrieve(invoiceId))) {
      throw new Error('Stripe did not retain the open balance after the declined invoice payment');
    }

    const goodMethodId = await attachTestCard('pm_card_visa');
    await stripe.invoices.pay(invoiceId, { payment_method: goodMethodId });
    const paidInvoice = await stripe.invoices.retrieve(invoiceId);
    if (!isScopedInvoice(paidInvoice) || paidInvoice.status !== 'paid' ||
        paidInvoice.amount_paid !== launchAmount || paidInvoice.amount_remaining !== 0) {
      throw new Error('The same Stripe invoice was not recorded as fully paid');
    }
    const payments = await stripe.invoicePayments.list({ invoice: invoiceId, status: 'paid', limit: 2 });
    const allocation = payments.data?.[0];
    const intentId = stripeId(allocation?.payment?.payment_intent);
    if (payments.has_more !== false || payments.data?.length !== 1 || !isId(allocation?.id, 'inpay_') ||
        allocation.livemode !== false || stripeId(allocation.invoice) !== invoiceId ||
        allocation.status !== 'paid' || allocation.amount_paid !== launchAmount || allocation.currency !== 'usd' ||
        allocation.payment?.type !== 'payment_intent' || !isId(intentId, 'pi_')) {
      throw new Error('Stripe did not prove one paid allocation to the subscription invoice');
    }
    const intent = await stripe.paymentIntents.retrieve(intentId);
    const chargeId = stripeId(intent.latest_charge);
    if (intent.id !== intentId || intent.livemode !== false || intent.status !== 'succeeded' ||
        stripeId(intent.customer) !== customerId || intent.amount_received !== launchAmount ||
        intent.currency !== 'usd' || !isId(chargeId, 'ch_')) {
      throw new Error('Stripe did not prove a captured payment for the invoice allocation');
    }

    await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
    const scheduled = await stripe.subscriptions.retrieve(subscriptionId);
    if (scheduled.id !== subscriptionId || scheduled.livemode !== false || stripeId(scheduled.customer) !== customerId ||
        scheduled.cancel_at_period_end !== true || scheduled.status === 'canceled') {
      throw new Error('Stripe did not persist period-end cancellation on the same subscription');
    }

    const isScopedCharge = value => value.id === chargeId && value.livemode === false &&
      stripeId(value.payment_intent) === intentId && stripeId(value.customer) === customerId &&
      value.currency === 'usd' && value.paid === true && value.captured === true &&
      value.disputed === false && value.amount_captured === launchAmount;
    const captured = await stripe.charges.retrieve(chargeId);
    if (!isScopedCharge(captured) || captured.refunded !== false || captured.amount_refunded !== 0) {
      throw new Error('Stripe charge readback did not prove an unrefunded scoped capture');
    }
    const refund = await stripe.refunds.create({
      charge: chargeId,
      amount: launchAmount,
      reason: 'requested_by_customer',
      metadata: { trovanLaunchSmoke: marker },
    });
    if (!isId(refund.id, 're_') || refund.status !== 'succeeded' || stripeId(refund.charge) !== chargeId ||
        stripeId(refund.payment_intent) !== intentId || refund.amount !== launchAmount || refund.currency !== 'usd') {
      throw new Error('Stripe did not confirm a completed refund of the subscription invoice payment');
    }
    const charge = await stripe.charges.retrieve(chargeId);
    if (!isScopedCharge(charge) || charge.refunded !== true || charge.amount_refunded !== launchAmount) {
      throw new Error('Stripe charge readback did not prove the full invoice payment refund');
    }

    return {
      marker,
      customerId,
      subscriptionId,
      invoiceId,
      invoicePaymentId: allocation.id,
      refundId: refund.id,
      prices: {
        launch: launchPrice.id,
        scale: scalePrice.id,
      },
      assistedInvoiceMode: true,
      failedPaymentExercised: true,
      periodEndCancellationExercised: true,
      refundExercised: true,
    };
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    const cleanupProblems = [];
    if (subscriptionId) {
      try {
        const canceled = await stripe.subscriptions.cancel(subscriptionId);
        if (canceled.id !== subscriptionId || canceled.livemode !== false || canceled.status !== 'canceled') {
          cleanupProblems.push('subscription');
        }
      } catch {
        cleanupProblems.push('subscription');
      }
    }
    if (customerId) {
      try {
        const deleted = await stripe.customers.del(customerId);
        if (deleted.id !== customerId || deleted.deleted !== true) cleanupProblems.push('customer');
      } catch {
        cleanupProblems.push('customer');
      }
    }
    if (cleanupProblems.length) {
      throw new Error(`Stripe sandbox fixture cleanup was not confirmed (${cleanupProblems.join(', ')}); review ${marker}`,
        { cause: primaryFailure });
    }
  }
}

export async function createStripeClientAndRun(config) {
  const stripe = new Stripe(config.secretKey, {
    apiVersion: '2026-02-25.clover',
    timeout: 10_000,
    maxNetworkRetries: 1,
  });
  return runStripeAssistedPilotExercise(stripe, config);
}
