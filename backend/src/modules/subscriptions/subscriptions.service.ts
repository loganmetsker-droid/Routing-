import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import {
  Subscription,
  SubscriptionStatus,
  SubscriptionPlan,
} from './entities/subscription.entity';
import { StripeWebhookEvent } from './entities/stripe-webhook-event.entity';
import { CreateSubscriptionDto } from './dto/create-subscription.dto';
import { assistedPilotPlanCatalog } from '../../../../shared/contracts';
import { AuditService } from '../../common/audit/audit.service';

type BillingActor = {
  userId?: string;
  email?: string;
  organizationId?: string;
};

export type StaffCollectedRecurring =
  | { state: 'unavailable'; reason: string }
  | { state: 'available'; source: 'verified_stripe_invoice_payments'; amountCents: number;
      windowStart: string; windowEnd: string; mode: 'live' | 'test' };

type InvoiceFact =
  | { state: 'not_found' | 'unverified' }
  | { state: 'verified'; invoiceId: string; amountCents: number; invoiceDate: string };
type OrganizationInvoiceFacts = { organizationId: string; paid: InvoiceFact; pastDue: InvoiceFact };
export type StaffInvoiceStatus =
  | { state: 'unavailable'; reason: string }
  | { state: 'available'; checkedAt: string; paidWindowDays: number; mode: 'live' | 'test';
      companies: OrganizationInvoiceFacts[]; paidCompanies: number; pastDueCompanies: number;
      unverifiedCompanies: number };

export const STAFF_INVOICE_COMPANY_LIMIT = 10;
const STAFF_PAID_WINDOW_DAYS = 45;
const STAFF_INVOICE_REQUEST: Stripe.RequestOptions = { timeout: 1000, maxNetworkRetries: 0 };
const COLLECTION_HISTORY_LIMIT = 500;
const COLLECTION_WINDOW_PAYMENT_LIMIT = 20;

@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);
  private stripe: Stripe;
  private staffInvoiceCheckRunning = false;
  private readonly planCatalog = assistedPilotPlanCatalog.map((plan) => ({
    ...plan,
    plan: plan.plan as SubscriptionPlan,
  }));

  constructor(
    @InjectRepository(Subscription)
    private readonly subscriptionRepository: Repository<Subscription>,
    @InjectRepository(StripeWebhookEvent)
    private readonly stripeWebhookEvents: Repository<StripeWebhookEvent>,
    private readonly configService: ConfigService,
    private readonly audit?: AuditService,
  ) {
    const stripeSecretKey = this.configService.get<string>('STRIPE_SECRET_KEY');

    // Only initialize Stripe if a valid API key is provided
    if (stripeSecretKey && !stripeSecretKey.includes('your_stripe_secret_key')) {
      this.stripe = new Stripe(stripeSecretKey, {
        apiVersion: '2026-02-25.clover',
        timeout: 5000,
        maxNetworkRetries: 0,
      });
      this.logger.log('Stripe initialized successfully');
    } else {
      this.logger.warn('Stripe API key not configured - subscription features disabled');
      // Create a mock Stripe instance to prevent errors
      this.stripe = null as any;
    }
  }

  private isStripeConfigured() {
    return Boolean(this.stripe);
  }

  private isSelfServeBillingEnabled() {
    return (
      this.configService.get<string>('SELF_SERVE_BILLING_ENABLED', 'false') ===
      'true'
    );
  }

  private getStripePriceId(plan: SubscriptionPlan) {
    if (plan === SubscriptionPlan.STARTER) {
      return (
        this.configService.get<string>('STRIPE_PRICE_LAUNCH') ||
        this.configService.get<string>('STRIPE_PRICE_STARTER')
      );
    }
    if (plan === SubscriptionPlan.PROFESSIONAL) {
      return (
        this.configService.get<string>('STRIPE_PRICE_SCALE') ||
        this.configService.get<string>('STRIPE_PRICE_PROFESSIONAL')
      );
    }
    return undefined;
  }

  private getSerializedPlans() {
    const selfServeEnabled = this.isSelfServeBillingEnabled();
    return this.planCatalog.map((plan) => ({
      ...plan,
      selfServeEnabled:
        selfServeEnabled && plan.plan !== SubscriptionPlan.ENTERPRISE,
      stripePriceConfigured: Boolean(this.getStripePriceId(plan.plan)),
    }));
  }

  private requireOrganizationId(organizationId?: string): string {
    if (!organizationId) {
      throw new BadRequestException('Billing operations require an organization context');
    }
    return organizationId;
  }

  private stripeObjectId(value: string | { id: string } | null | undefined): string | null {
    if (typeof value === 'string') return value;
    return value && typeof value.id === 'string' ? value.id : null;
  }

  private async verifiedPaymentChargeId(payment: Stripe.InvoicePayment, invoice: Stripe.Invoice,
    customerId: string, expectedFullRefund?: Stripe.Refund,
    ...options: [] | [Stripe.RequestOptions]): Promise<string | null> {
    let chargeId: string | null = null;
    let intentReceived: number | null = null;
    let intentId: string | null = null;
    if (payment.payment?.type === 'payment_intent') {
      intentId = this.stripeObjectId(payment.payment.payment_intent);
      if (!intentId) return null;
      const intent = await this.stripe.paymentIntents.retrieve(intentId, ...options);
      if (intent.id !== intentId || intent.status !== 'succeeded' ||
        intent.livemode !== invoice.livemode || intent.currency !== invoice.currency ||
        this.stripeObjectId(intent.customer) !== customerId ||
        !Number.isSafeInteger(intent.amount_received) || intent.amount_received < payment.amount_paid!) return null;
      intentReceived = intent.amount_received;
      chargeId = this.stripeObjectId(intent.latest_charge);
    } else if (payment.payment?.type === 'charge') {
      chargeId = this.stripeObjectId(payment.payment.charge);
    } else {
      // Payment records and out-of-band settlements need a separate reviewed
      // cash-source contract; they do not prove a Stripe charge here.
      return null;
    }
    if (!chargeId) return null;
    const charge = await this.stripe.charges.retrieve(chargeId, ...options);
    if (charge.id !== chargeId || charge.status !== 'succeeded' || charge.paid !== true || charge.captured !== true ||
      charge.livemode !== invoice.livemode || charge.currency !== invoice.currency ||
      this.stripeObjectId(charge.customer) !== customerId ||
      this.stripeObjectId(charge.payment_intent) !== intentId ||
      !Number.isSafeInteger(charge.amount) || charge.amount < payment.amount_paid! ||
      !Number.isSafeInteger(charge.amount_captured) || charge.amount_captured < payment.amount_paid! ||
      charge.amount_captured > charge.amount ||
      (intentReceived !== null && charge.amount_captured > intentReceived) ||
      charge.disputed !== false || !Number.isSafeInteger(charge.amount_refunded)) return null;
    if (expectedFullRefund) {
      // An exact one-charge settlement is required before the tax-excluded
      // recurring invoice amount can be reversed. Shared/partial charges need
      // a separate allocation contract and remain unavailable.
      if (charge.amount !== payment.amount_paid || charge.amount_captured !== payment.amount_paid ||
        charge.amount_refunded !== payment.amount_paid || charge.refunded !== true ||
        expectedFullRefund.status !== 'succeeded' ||
        expectedFullRefund.amount !== payment.amount_paid ||
        expectedFullRefund.currency !== invoice.currency ||
        this.stripeObjectId(expectedFullRefund.charge) !== chargeId ||
        this.stripeObjectId(expectedFullRefund.payment_intent) !== intentId) return null;
    } else if (charge.amount_refunded !== 0 || charge.refunded !== false) return null;
    const refunds = await this.stripe.refunds.list({ charge: chargeId, limit: 100 }, ...options);
    if (refunds.has_more !== false || !Array.isArray(refunds.data)) return null;
    const effective = refunds.data.filter((refund) => !['failed', 'canceled'].includes(refund.status ?? ''));
    if (expectedFullRefund) {
      const [scoped] = effective;
      if (effective.length !== 1 || scoped.id !== expectedFullRefund.id ||
        scoped.status !== expectedFullRefund.status || scoped.amount !== expectedFullRefund.amount ||
        scoped.created !== expectedFullRefund.created || scoped.currency !== expectedFullRefund.currency ||
        this.stripeObjectId(scoped.charge) !== chargeId ||
        this.stripeObjectId(scoped.payment_intent) !== intentId) return null;
    } else if (effective.length !== 0) return null;
    return chargeId;
  }

  private paymentSource(payment: Stripe.InvoicePayment): string | null {
    const source = payment.payment;
    if (source?.type !== 'payment_intent' && source?.type !== 'charge') return null;
    const id = this.stripeObjectId(source.type === 'charge' ? source.charge : source.payment_intent);
    return id ? source.type + ':' + id : null;
  }

  /** An invoice's `paid` status can also result from balance credits or a
   * manual out-of-band mark. Keep the staff paid label for verified Stripe
   * payment allocations only; ambiguous/refunded payments need review. */
  private async hasVerifiedStripeInvoicePayment(invoice: Stripe.Invoice, customerId: string, asOf: Date,
    expected?: { payment: Stripe.InvoicePayment; charges: Set<string> }, expectedFullRefund?: Stripe.Refund,
    ...options: [] | [Stripe.RequestOptions]): Promise<boolean> {
    const withOutOfBand = invoice as Stripe.Invoice & { paid_out_of_band?: boolean };
    if (withOutOfBand.paid_out_of_band === true ||
      !Number.isSafeInteger(invoice.total) || invoice.total <= 0 ||
      invoice.amount_due !== invoice.total || invoice.amount_paid !== invoice.amount_due ||
      invoice.starting_balance !== 0 || invoice.pre_payment_credit_notes_amount !== 0 ||
      invoice.post_payment_credit_notes_amount !== 0) return false;

    // A fixed sixth result detects truncation without unbounded provider work.
    const page = await this.stripe.invoicePayments.list({ invoice: invoice.id, limit: 6 }, ...options);
    if (page.has_more !== false || !Array.isArray(page.data) || page.data.length < 1 || page.data.length > 5) return false;
    if (expected) {
      const [scoped] = page.data;
      const { payment } = expected;
      if (page.data.length !== 1 || scoped.id !== payment.id || scoped.created !== payment.created ||
        scoped.status_transitions?.paid_at !== payment.status_transitions?.paid_at ||
        scoped.amount_paid !== payment.amount_paid || this.paymentSource(scoped) !== this.paymentSource(payment)) return false;
    }
    const seenPayments = new Set<string>();
    let allocatedCents = 0;
    // A later response cannot retroactively verify payment at the snapshot.
    const through = Math.floor(Math.min(Date.now(), asOf.getTime()) / 1000);
    if (!Number.isSafeInteger(through)) return false;
    for (const payment of page.data) {
      const paidAt = payment.status_transitions?.paid_at;
      if (!payment.id || seenPayments.has(payment.id) ||
        this.stripeObjectId(payment.invoice) !== invoice.id ||
        payment.status !== 'paid' || payment.currency !== invoice.currency ||
        payment.livemode !== invoice.livemode ||
        !Number.isSafeInteger(payment.amount_paid) || (payment.amount_paid ?? 0) <= 0 ||
        !Number.isSafeInteger(payment.created) || payment.created <= 0 ||
        !Number.isSafeInteger(paidAt) || paidAt < payment.created || paidAt > through) return false;
      seenPayments.add(payment.id);
      allocatedCents += payment.amount_paid!;
      if (!Number.isSafeInteger(allocatedCents) || allocatedCents > invoice.amount_paid) return false;
    }
    if (allocatedCents !== invoice.amount_paid) return false;
    // At most five independent provider chains, each with the Stripe client's
    // bounded request timeout; do not serialize five slow payment lookups.
    const chargeIds = await Promise.all(page.data.map((payment) =>
      this.verifiedPaymentChargeId(payment, invoice, customerId, expectedFullRefund, ...options)));
    if (!chargeIds.every(Boolean) || new Set(chargeIds).size !== chargeIds.length) return false;
    if (expected) {
      const [charge] = chargeIds;
      if (!charge || expected.charges.has(charge)) return false;
      expected.charges.add(charge);
    }
    return true;
  }

  private async completeStripeHistory<T extends { id: string }>(
    listPage: (startingAfter?: string) => Promise<{ data: T[]; has_more: boolean }>,
  ): Promise<T[] | null> {
    const results: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await listPage(cursor);
      if (!page || !Array.isArray(page.data) || typeof page.has_more !== 'boolean' ||
        page.data.length > 100 || (page.has_more && page.data.length === 0)) return null;
      for (const item of page.data) {
        if (!item?.id || seen.has(item.id)) return null;
        seen.add(item.id);
        results.push(item);
      }
      if (!page.has_more) return results;
      if (results.length >= COLLECTION_HISTORY_LIMIT) return null;
      cursor = page.data.at(-1)?.id;
    } while (cursor);
    return null;
  }

  /** Independent invoice facts, not an entitlement, revenue amount or renewal status. */
  async getStaffInvoiceStatus(asOf: Date, organizationIds: string[]): Promise<StaffInvoiceStatus> {
    const unavailable = (reason: string): StaffInvoiceStatus => ({ state: 'unavailable', reason });
    const unverified: InvoiceFact = { state: 'unverified' };
    if (this.configService.get<string>('TROVAN_INVOICE_STATUS_ENABLED') !== 'true') {
      return unavailable('invoice_status_disabled');
    }
    if (!this.stripe || !Number.isFinite(asOf.getTime())) return unavailable('provider_unavailable');
    if (organizationIds.length > STAFF_INVOICE_COMPANY_LIMIT ||
        new Set(organizationIds).size !== organizationIds.length) {
      return unavailable('company_coverage_limit');
    }
    if (this.staffInvoiceCheckRunning) return unavailable('invoice_check_in_progress');
    this.staffInvoiceCheckRunning = true;
    try {
      const livemode = this.stripeLivemode();
      // Include non-target binding rows so a shared Stripe identity cannot
      // accidentally verify an invoice for two different owners.
      const bindings = await this.subscriptionRepository.find({
        select: ['organizationId', 'stripeCustomerId', 'stripeSubscriptionId'], take: 51,
      });
      if (bindings.length > 50) return unavailable('binding_coverage_limit');
      const companies = await Promise.all(organizationIds.map(async (organizationId): Promise<OrganizationInvoiceFacts> => {
        const unknown = { organizationId, paid: unverified, pastDue: unverified };
        const owned = bindings.filter((row) => row.organizationId === organizationId);
        if (owned.length !== 1) return unknown;
        const binding = owned[0];
        if (!binding.stripeCustomerId || !binding.stripeSubscriptionId || bindings.some((row) =>
          row !== binding && (row.stripeSubscriptionId === binding.stripeSubscriptionId ||
            row.stripeCustomerId === binding.stripeCustomerId))) return unknown;
        try {
          const subscription = await this.stripe.subscriptions.retrieve(binding.stripeSubscriptionId, STAFF_INVOICE_REQUEST);
          if (subscription.id !== binding.stripeSubscriptionId || subscription.livemode !== livemode ||
              this.stripeObjectId(subscription.customer) !== binding.stripeCustomerId) return unknown;
        } catch {
          return unknown;
        }
        const [paid, pastDue] = await Promise.all([
          this.readStaffInvoiceFact(binding, 'paid', asOf, livemode).catch(() => unverified),
          this.readStaffInvoiceFact(binding, 'open', asOf, livemode).catch(() => unverified),
        ]);
        if (paid.state === 'verified' && pastDue.state === 'verified' &&
            paid.invoiceId === pastDue.invoiceId) return unknown;
        return { organizationId, paid, pastDue };
      }));
      return { state: 'available', checkedAt: asOf.toISOString(), paidWindowDays: STAFF_PAID_WINDOW_DAYS,
        mode: livemode ? 'live' : 'test', companies,
        paidCompanies: companies.filter((row) => row.paid.state === 'verified').length,
        pastDueCompanies: companies.filter((row) => row.pastDue.state === 'verified').length,
        unverifiedCompanies: companies.filter((row) => row.paid.state === 'unverified' ||
          row.pastDue.state === 'unverified').length };
    } catch {
      return unavailable('provider_unavailable');
    } finally {
      this.staffInvoiceCheckRunning = false;
    }
  }

  private async readStaffInvoiceFact(binding: Subscription, status: 'paid' | 'open',
    asOf: Date, livemode: boolean): Promise<InvoiceFact> {
    const now = Math.floor(asOf.getTime() / 1000);
    const since = now - STAFF_PAID_WINDOW_DAYS * 86400;
    const unverified: InvoiceFact = { state: 'unverified' };
    const limit = status === 'paid' ? 4 : 51;
    const page = await this.stripe.invoices.list({
      subscription: binding.stripeSubscriptionId, status, limit,
      ...(status === 'paid' ? { created: { gte: since, lte: now } } : {}),
    }, STAFF_INVOICE_REQUEST);
    if (page.has_more !== false || !Array.isArray(page.data) || page.data.length >= limit) return unverified;
    const seen = new Set<string>();
    const candidateInvoices: Stripe.Invoice[] = [];
    let ambiguous = false;
    for (const invoice of page.data) {
      const linkedSubscription = invoice.parent?.type === 'subscription_details'
        ? this.stripeObjectId(invoice.parent.subscription_details?.subscription) : null;
      if (typeof invoice.id !== 'string' || !/^in_[A-Za-z0-9_]{1,128}$/.test(invoice.id) ||
          seen.has(invoice.id) || linkedSubscription !== binding.stripeSubscriptionId ||
          this.stripeObjectId(invoice.customer) !== binding.stripeCustomerId ||
          invoice.livemode !== livemode || invoice.status !== status ||
          !Number.isSafeInteger(invoice.created) || invoice.created <= 0 || invoice.created > now ||
          (status === 'paid' && invoice.created < since)) return unverified;
      seen.add(invoice.id);
      if (invoice.currency !== 'usd' || !Number.isSafeInteger(invoice.amount_remaining) ||
          invoice.amount_remaining < 0) {
        ambiguous = true;
        continue;
      }
      if (status === 'paid') {
        if (invoice.amount_remaining === 0 && Number.isSafeInteger(invoice.amount_paid) &&
            invoice.amount_paid > 0) candidateInvoices.push(invoice);
        else ambiguous = true;
      } else if (invoice.amount_remaining > 0) {
        if (!Number.isSafeInteger(invoice.amount_due) || !Number.isSafeInteger(invoice.amount_paid) ||
            invoice.amount_paid < 0 || invoice.amount_due - invoice.amount_paid !== invoice.amount_remaining ||
            !Number.isSafeInteger(invoice.due_date) || !invoice.due_date ||
            invoice.due_date < invoice.created) ambiguous = true;
        else if (invoice.due_date < now) candidateInvoices.push(invoice);
      }
    }
    if (status === 'open') {
      const invoice = candidateInvoices.sort((a, b) => a.due_date! - b.due_date!)[0];
      if (invoice) return { state: 'verified', invoiceId: invoice.id, amountCents: invoice.amount_remaining,
        invoiceDate: new Date(invoice.due_date! * 1000).toISOString() };
    } else {
      const verified = await Promise.all(candidateInvoices.map(async (invoice) => ({
        invoice, verified: await this.hasVerifiedStripeInvoicePayment(invoice, binding.stripeCustomerId, asOf,
          undefined, undefined, STAFF_INVOICE_REQUEST).catch(() => false),
      })));
      const match = verified.filter((item) => item.verified)
        .sort((a, b) => b.invoice.created - a.invoice.created)[0]?.invoice;
      if (match) return { state: 'verified', invoiceId: match.id, amountCents: match.amount_paid,
        invoiceDate: new Date(match.created * 1000).toISOString() };
      if (candidateInvoices.length) ambiguous = true;
    }
    return { state: ambiguous ? 'unverified' : 'not_found' };
  }

  /** Pilot-only, deliberately narrow cash evidence. A partial, mixed, credited,
   * usage-based, refunded or unbound payment cannot be assigned to recurring
   * collections without a reviewed allocation. Never turn that into zero. */
  async getStaffCollectedRecurring(asOf: Date, operatorOrganizationId: string): Promise<StaffCollectedRecurring> {
    const unavailable = (reason: string): StaffCollectedRecurring => ({ state: 'unavailable', reason });
    if (this.configService.get<string>('TROVAN_COLLECTED_RECURRING_ENABLED') !== 'true') {
      return unavailable('collections_source_disabled');
    }
    const key = this.configService.get<string>('STRIPE_SECRET_KEY')?.trim() ?? '';
    const liveMode = /^(sk|rk)_live_/.test(key) ? true
      : /^(sk|rk)_test_/.test(key) ? false : null;
    if (!this.stripe || liveMode === null || !Number.isFinite(asOf.getTime()) ||
      !operatorOrganizationId) return unavailable('stripe_configuration_unavailable');
    const windowStart = new Date(asOf.getTime() - 30 * 86_400_000);
    try {
      const bindings = await this.subscriptionRepository.find({ select: [
        'organizationId', 'stripeCustomerId', 'stripeSubscriptionId',
      ] });
      const bySubscription = new Map<string, { organizationId: string; customerId: string }>();
      const byCustomer = new Map<string, string>();
      for (const row of bindings) {
        if (!row.organizationId || row.organizationId === operatorOrganizationId ||
          !row.stripeCustomerId || !row.stripeSubscriptionId ||
          bySubscription.has(row.stripeSubscriptionId) ||
          (byCustomer.has(row.stripeCustomerId) &&
            byCustomer.get(row.stripeCustomerId) !== row.organizationId)) {
          return unavailable('subscription_binding_review_required');
        }
        bySubscription.set(row.stripeSubscriptionId, {
          organizationId: row.organizationId, customerId: row.stripeCustomerId,
        });
        byCustomer.set(row.stripeCustomerId, row.organizationId);
      }

      // Stripe's `created` timestamp is not its eventual `paid_at` timestamp.
      // Scan all paid allocations, with a hard ceiling; filtering by creation
      // would silently miss an old invoice paid during this 30-day window.
      const payments = await this.completeStripeHistory<Stripe.InvoicePayment>((startingAfter) =>
        this.stripe.invoicePayments.list({ status: 'paid', limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}) }));
      const refunds = await this.completeStripeHistory<Stripe.Refund>((startingAfter) =>
        this.stripe.refunds.list({ limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}) }));
      if (!payments || !refunds) return unavailable('incomplete_stripe_history');
      const recent: Stripe.InvoicePayment[] = [];
      for (const payment of payments) {
        const paidAt = payment.status_transitions?.paid_at;
        if (payment.status !== 'paid' || !Number.isSafeInteger(payment.created) ||
          !Number.isSafeInteger(paidAt) || !paidAt || paidAt < payment.created ||
          paidAt * 1000 > asOf.getTime() || payment.livemode !== liveMode) {
          return unavailable('payment_evidence_review_required');
        }
        if (paidAt * 1000 >= windowStart.getTime()) recent.push(payment);
      }
      const refundsByPayment = new Map<string, Stripe.Refund>();
      for (const refund of refunds) {
        if (!Number.isSafeInteger(refund.created) || refund.created <= 0 ||
          refund.created * 1000 > asOf.getTime()) return unavailable('refund_evidence_review_required');
        if (['failed', 'canceled'].includes(refund.status ?? '')) continue;
        if (refund.status !== 'succeeded') return unavailable('refund_attribution_pending');
        // This operational metric uses the successful refund object's creation
        // date as its event date, not GAAP recognition or payout settlement.
        if (refund.created * 1000 < windowStart.getTime()) continue;
        const chargeId = this.stripeObjectId(refund.charge);
        const intentId = this.stripeObjectId(refund.payment_intent);
        if (!refund.id || !chargeId || refund.currency !== 'usd' ||
          !Number.isSafeInteger(refund.amount) || refund.amount <= 0) {
          return unavailable('refund_evidence_review_required');
        }
        const matched = payments.filter((payment) =>
          payment.payment?.type === 'payment_intent' ?
            Boolean(intentId) && this.stripeObjectId(payment.payment.payment_intent) === intentId :
            payment.payment?.type === 'charge' && !intentId &&
            this.stripeObjectId(payment.payment.charge) === chargeId);
        if (matched.length !== 1 || refundsByPayment.has(matched[0].id) ||
          refund.created < (matched[0].status_transitions?.paid_at ?? Infinity)) {
          return unavailable('refund_attribution_pending');
        }
        refundsByPayment.set(matched[0].id, refund);
      }
      const recentIds = new Set(recent.map((payment) => payment.id));
      const relevant = payments.filter((payment) => recentIds.has(payment.id) || refundsByPayment.has(payment.id));
      if (relevant.length > COLLECTION_WINDOW_PAYMENT_LIMIT) return unavailable('collection_volume_review_required');

      let amount = 0n;
      const seenInvoices = new Set<string>();
      const charges = new Set<string>();
      // A source shared with another allocation (even outside the window)
      // cannot be attributed without an independently verified split.
      const uses = new Map<string, number>();
      for (const payment of payments) {
        const source = this.paymentSource(payment);
        if (source) uses.set(source, (uses.get(source) ?? 0) + 1);
      }
      for (const payment of relevant) {
        const source = this.paymentSource(payment);
        if (!source || uses.get(source) !== 1) return unavailable('payment_allocation_review_required');
        const invoiceId = this.stripeObjectId(payment.invoice);
        if (!invoiceId || seenInvoices.has(invoiceId) || payment.currency !== 'usd' ||
          !Number.isSafeInteger(payment.amount_paid) || (payment.amount_paid ?? 0) <= 0) {
          return unavailable('payment_allocation_review_required');
        }
        seenInvoices.add(invoiceId);
        const invoice = await this.stripe.invoices.retrieve(invoiceId);
        const subscriptionId = invoice.parent?.type === 'subscription_details'
          ? this.stripeObjectId(invoice.parent.subscription_details?.subscription) : null;
        const bound = subscriptionId ? bySubscription.get(subscriptionId) : null;
        if (!bound || invoice.id !== invoiceId || invoice.status !== 'paid' ||
          invoice.currency !== 'usd' || invoice.livemode !== liveMode ||
          payment.livemode !== liveMode || this.stripeObjectId(invoice.customer) !== bound.customerId ||
          invoice.on_behalf_of !== null || invoice.shipping_cost !== null ||
          !Number.isSafeInteger(invoice.total) || invoice.total <= 0 ||
          !Number.isSafeInteger(invoice.total_excluding_tax) ||
          (invoice.total_excluding_tax ?? 0) <= 0 ||
          (invoice.total_excluding_tax ?? 0) > invoice.total ||
          invoice.amount_due !== invoice.total || invoice.amount_paid !== invoice.total ||
          invoice.amount_remaining !== 0 || payment.amount_paid !== invoice.total ||
          invoice.starting_balance !== 0 || invoice.pre_payment_credit_notes_amount !== 0 ||
          invoice.post_payment_credit_notes_amount !== 0 ||
          invoice.total_pretax_credit_amounts?.some((credit) =>
            credit.type === 'credit_balance_transaction')) {
          return unavailable('invoice_classification_review_required');
        }
        const lines = await this.stripe.invoices.listLineItems(invoiceId, { limit: 100 });
        if (lines.has_more !== false || !Array.isArray(lines.data) || lines.data.length === 0 ||
          new Set(lines.data.map((line) => line.id)).size !== lines.data.length) {
          return unavailable('invoice_lines_incomplete');
        }
        for (const line of lines.data) {
          const details = line.parent?.type === 'subscription_item_details'
            ? line.parent.subscription_item_details : null;
          const linePriceId = this.stripeObjectId(line.pricing?.price_details?.price);
          if (!details || details.proration || details.subscription !== subscriptionId ||
            line.invoice !== invoiceId || line.currency !== 'usd' || line.livemode !== liveMode ||
            !Number.isSafeInteger(line.amount) || line.amount < 0 || !linePriceId ||
            line.pretax_credit_amounts?.some((credit) => credit.type === 'credit_balance_transaction')) {
            return unavailable('invoice_lines_review_required');
          }
          const price = await this.stripe.prices.retrieve(linePriceId);
          if (price.id !== linePriceId || price.livemode !== liveMode || price.currency !== 'usd' ||
            price.type !== 'recurring' || price.recurring?.usage_type !== 'licensed' ||
            price.recurring?.interval !== 'month') {
            return unavailable('nonrecurring_price_review_required');
          }
        }
        const fullRefund = refundsByPayment.get(payment.id);
        if (!await this.hasVerifiedStripeInvoicePayment(invoice, bound.customerId, asOf, { payment, charges }, fullRefund)) {
          return unavailable('payment_evidence_review_required');
        }
        if (recentIds.has(payment.id)) amount += BigInt(invoice.total_excluding_tax!);
        if (fullRefund) amount -= BigInt(invoice.total_excluding_tax!);
        if (amount > BigInt(Number.MAX_SAFE_INTEGER) || amount < BigInt(Number.MIN_SAFE_INTEGER)) {
          return unavailable('collection_total_out_of_range');
        }
      }
      return { state: 'available', source: 'verified_stripe_invoice_payments',
        amountCents: Number(amount), windowStart: windowStart.toISOString(),
        windowEnd: asOf.toISOString(), mode: liveMode ? 'live' : 'test' };
    } catch {
      // Provider or repository failure cannot become a stale or partial total.
      return unavailable('stripe_unavailable');
    }
  }

  getPlanCatalog() {
    return {
      stripeConfigured: this.isStripeConfigured(),
      billingMode: this.isSelfServeBillingEnabled()
        ? 'self_serve'
        : 'assisted_pilot',
      plans: this.getSerializedPlans(),
    };
  }

  async getBillingOverview({
    userId,
    email,
    organizationId,
  }: {
    userId?: string;
    email?: string;
    organizationId?: string;
  }) {
    const subscriptions = userId
      ? await this.getCustomerSubscriptions(userId, organizationId)
      : [];
    const activeSubscription =
      subscriptions.find((subscription) =>
        [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING].includes(
          subscription.status,
        ),
      ) || subscriptions[0] || null;

    return {
      generatedAt: new Date().toISOString(),
      stripeConfigured: this.isStripeConfigured(),
      organizationId: organizationId || null,
      billingContactEmail: email || null,
      activeSubscription,
      subscriptions,
      billingMode: this.isSelfServeBillingEnabled()
        ? 'self_serve'
        : 'assisted_pilot',
      plans: this.getSerializedPlans(),
      controls: {
        selfServeEnabled: this.isSelfServeBillingEnabled(),
        invoiceAutomationReady:
          this.isSelfServeBillingEnabled() && this.isStripeConfigured(),
        failedPaymentHandlingReady:
          this.isStripeConfigured() &&
          Boolean(this.configService.get<string>('STRIPE_WEBHOOK_SECRET')),
        webhookConfigured: Boolean(
          this.configService.get<string>('STRIPE_WEBHOOK_SECRET'),
        ),
      },
      recommendations: this.isSelfServeBillingEnabled()
        ? this.isStripeConfigured()
          ? []
          : [
              'Configure STRIPE_SECRET_KEY and Launch/Scale price IDs before enabling paid self-serve billing.',
            ]
        : [
            'Assisted-pilot billing is active. Public checkout and automated entitlements are intentionally disabled.',
          ],
    };
  }

  /** Staff-only evidence for the latest bound subscription invoice. This is
   * informational and never changes service access or customer entitlements. */
  async getStaffBillingEvidence(organizationId: string) {
    const checkedAt = new Date().toISOString();
    const unknown = (source: string) => ({ state: 'unknown' as const, source, checkedAt,
      invoiceId: null, invoiceStatus: null, subscriptionStatus: null,
      invoiceCreatedAt: null, amountPaid: null, amountRemaining: null, currency: null });
    const bindings = await this.subscriptionRepository.find({
      where: { organizationId }, order: { createdAt: 'DESC' }, take: 2,
    });
    if (bindings.length === 0) return unknown('no_binding');
    if (bindings.length !== 1) return unknown('ambiguous_binding');
    if (!this.stripe) return unknown('provider_unavailable');

    const binding = bindings[0];
    try {
      const [subscription, response] = await Promise.all([
        this.stripe.subscriptions.retrieve(binding.stripeSubscriptionId),
        this.stripe.invoices.list({ subscription: binding.stripeSubscriptionId, limit: 1 }),
      ]);
      const customerId = typeof subscription.customer === 'string'
        ? subscription.customer : subscription.customer?.id;
      if (subscription.id !== binding.stripeSubscriptionId ||
        customerId !== binding.stripeCustomerId ||
        subscription.livemode !== this.stripeLivemode()) return unknown('binding_mismatch');

      const invoice = response.data[0];
      if (!invoice) return { ...unknown('stripe_live'), subscriptionStatus: subscription.status };
      const invoiceCustomerId = typeof invoice.customer === 'string'
        ? invoice.customer : invoice.customer?.id;
      const invoiceWithLegacySubscription = invoice as Stripe.Invoice & { subscription?: string | Stripe.Subscription };
      if (invoice.parent && invoice.parent.type !== 'subscription_details') return unknown('binding_mismatch');
      const invoiceSubscription = invoice.parent
        ? invoice.parent.subscription_details?.subscription
        : invoiceWithLegacySubscription.subscription;
      const invoiceSubscriptionId = typeof invoiceSubscription === 'string'
        ? invoiceSubscription : invoiceSubscription?.id;
      if (invoiceCustomerId !== binding.stripeCustomerId ||
        invoiceSubscriptionId !== binding.stripeSubscriptionId ||
        invoice.livemode !== this.stripeLivemode()) return unknown('binding_mismatch');
      const ageSeconds = Math.floor(Date.now() / 1000) - invoice.created;
      if (!Number.isSafeInteger(invoice.created) || ageSeconds < 0 || ageSeconds > 45 * 86400) {
        return unknown('stale_invoice');
      }
      const paidCandidate = invoice.status === 'paid' && invoice.total > 0 &&
        invoice.amount_paid > 0 && invoice.amount_remaining === 0;
      if (paidCandidate && !await this.hasVerifiedStripeInvoicePayment(invoice, binding.stripeCustomerId, new Date(checkedAt))) {
        return { ...unknown('payment_unverified'), subscriptionStatus: subscription.status,
          invoiceId: invoice.id, invoiceStatus: invoice.status,
          invoiceCreatedAt: new Date(invoice.created * 1000).toISOString(), currency: invoice.currency };
      }
      const state = paidCandidate ? 'paid'
        : invoice.status === 'open' && invoice.amount_remaining > 0
          ? invoice.due_date && invoice.due_date < Math.floor(Date.now() / 1000)
            ? 'past_due' : 'unpaid'
          : invoice.status === 'uncollectible' && invoice.amount_remaining > 0
            ? 'unpaid' : 'unknown';
      return {
        state,
        source: 'stripe_live',
        checkedAt,
        invoiceId: invoice.id,
        invoiceStatus: invoice.status,
        subscriptionStatus: subscription.status,
        invoiceCreatedAt: new Date(invoice.created * 1000).toISOString(),
        amountPaid: invoice.amount_paid,
        amountRemaining: invoice.amount_remaining,
        currency: invoice.currency,
      };
    } catch {
      return unknown('provider_unavailable');
    }
  }

  /**
   * Create a new subscription
   */
  async createSubscription(
    dto: CreateSubscriptionDto,
    actor: BillingActor = {},
  ): Promise<{ subscription: Subscription; clientSecret: string }> {
    if (!this.isSelfServeBillingEnabled()) {
      throw new ForbiddenException(
        'Self-service billing is disabled. Contact Trovan to start or change an assisted pilot.',
      );
    }
    if (!this.stripe) {
      throw new Error('Stripe is not configured. Please set STRIPE_SECRET_KEY in environment variables.');
    }
    if (dto.plan === SubscriptionPlan.ENTERPRISE) {
      throw new BadRequestException(
        'Enterprise billing requires a signed custom order form.',
      );
    }
    const stripePriceId = this.getStripePriceId(dto.plan);
    if (!stripePriceId) {
      throw new BadRequestException(
        `Stripe price is not configured for ${dto.plan}`,
      );
    }

    const organizationId = this.requireOrganizationId(actor.organizationId);
    const userId = actor.userId || dto.userId;
    const email = actor.email || dto.email;

    this.logger.log(`Creating subscription for user ${userId}`);

    // Check if customer already exists
    let customer: Stripe.Customer;
    const existingSubscription = await this.subscriptionRepository.findOne({
      where: { userId, organizationId },
    });

    if (existingSubscription) {
      customer = await this.stripe.customers.retrieve(
        existingSubscription.stripeCustomerId,
      ) as Stripe.Customer;
    } else {
      // Create Stripe customer
      customer = await this.stripe.customers.create({
        email,
        metadata: { userId, organizationId },
      });
    }

    // Attach payment method to customer
    await this.stripe.paymentMethods.attach(dto.paymentMethodId, {
      customer: customer.id,
    });

    // Set as default payment method
    await this.stripe.customers.update(customer.id, {
      invoice_settings: {
        default_payment_method: dto.paymentMethodId,
      },
    });

    // Create Stripe subscription
    const stripeSubscription = await this.stripe.subscriptions.create({
      customer: customer.id,
      items: [{ price: stripePriceId }],
      payment_behavior: 'default_incomplete',
      payment_settings: { save_default_payment_method: 'on_subscription' },
      expand: ['latest_invoice.payment_intent'],
      metadata: { userId, organizationId },
    });

    const invoice = stripeSubscription.latest_invoice as Stripe.Invoice;
    const paymentIntent = (invoice as any).payment_intent as Stripe.PaymentIntent;

    // Save subscription to database
    const subscription = this.subscriptionRepository.create({
      userId,
      organizationId,
      stripeCustomerId: customer.id,
      stripeSubscriptionId: stripeSubscription.id,
      plan: dto.plan,
      status: stripeSubscription.status as SubscriptionStatus,
      currentPeriodStart: new Date((stripeSubscription as any).current_period_start * 1000),
      currentPeriodEnd: new Date((stripeSubscription as any).current_period_end * 1000),
      cancelAtPeriodEnd: (stripeSubscription as any).cancel_at_period_end,
    });

    await this.subscriptionRepository.save(subscription);

    return {
      subscription,
      clientSecret: paymentIntent.client_secret,
    };
  }

  /**
   * Get customer subscriptions
   */
  async getCustomerSubscriptions(
    userId: string,
    organizationId?: string,
  ): Promise<Subscription[]> {
    const scopedOrganizationId = this.requireOrganizationId(organizationId);
    return this.subscriptionRepository.find({
      where: { userId, organizationId: scopedOrganizationId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Get subscription by ID
   */
  async getSubscription(id: string, organizationId?: string): Promise<Subscription> {
    const scopedOrganizationId = this.requireOrganizationId(organizationId);
    const subscription = await this.subscriptionRepository.findOne({
      where: { id, organizationId: scopedOrganizationId },
    });

    if (!subscription) {
      throw new NotFoundException(`Subscription ${id} not found`);
    }

    return subscription;
  }

  /**
   * Cancel subscription
   */
  async cancelSubscription(
    id: string,
    organizationId?: string,
    userId?: string,
  ): Promise<Subscription> {
    if (!this.isSelfServeBillingEnabled()) {
      throw new ForbiddenException('Self-service cancellation is disabled; contact Trovan support under your signed order form.');
    }
    if (!this.stripe) {
      throw new Error('Stripe is not configured. Please set STRIPE_SECRET_KEY in environment variables.');
    }

    const scopedOrganizationId = this.requireOrganizationId(organizationId);
    this.stripeLivemode();
    const target = await this.getSubscription(id, scopedOrganizationId);
    const saved = await this.subscriptionRepository.manager.transaction(async manager => {
      await manager.query("SET LOCAL lock_timeout = '5s'");
      await manager.query("SET LOCAL statement_timeout = '15s'");
      const subscriptions = manager.getRepository(Subscription);
      const matches = await subscriptions.find({
        where: { stripeSubscriptionId: target.stripeSubscriptionId },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const subscription = matches[0];
      if (matches.length !== 1 || subscription.id !== id || subscription.organizationId !== scopedOrganizationId) {
        throw new ServiceUnavailableException('Subscription binding requires operator review');
      }
      // Share the webhook's row lock; never save an obsolete whole-row snapshot.
      // Verify the provider/customer binding before making a remote mutation.
      this.reconciledState(await this.stripe.subscriptions.retrieve(subscription.stripeSubscriptionId), subscription);
      const current = await this.stripe.subscriptions.update(subscription.stripeSubscriptionId, {
        cancel_at_period_end: true,
      });
      const state = this.reconciledState(current, subscription);
      if (!state.cancelAtPeriodEnd) throw new ServiceUnavailableException('Cancellation was not confirmed');
      await subscriptions.update(subscription.id, state);
      return subscriptions.findOneByOrFail({ id: subscription.id });
    }).catch(error => {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException('Cancellation requires retry or operator review');
    });
    this.audit?.record({
      actorId: userId || 'organization-operator',
      actorType: 'user',
      entityType: 'subscription',
      entityId: saved.id,
      action: 'pilot.funnel.cancellation-scheduled',
      source: 'user',
      newValue: {
        cancelAtPeriodEnd: true,
        plan: saved.plan,
        currentPeriodEnd: saved.currentPeriodEnd,
      },
      metadata: { organizationId: saved.organizationId },
    });
    return saved;
  }

  /**
   * Handle Stripe webhook events
   */
  async handleWebhookEvent(event: Stripe.Event): Promise<void> {
    if (!this.stripe) {
      throw new ServiceUnavailableException('Stripe reconciliation is not configured');
    }
    if (!event.id || !event.type || event.livemode !== this.stripeLivemode() ||
      event.account || (event as Stripe.Event & { context?: string }).context) {
      throw new BadRequestException('Stripe event is outside the configured account or mode');
    }
    try {
      await this.stripeWebhookEvents.manager.transaction('READ COMMITTED', async manager => {
        await manager.query("SET LOCAL lock_timeout = '5s'");
        await manager.query("SET LOCAL statement_timeout = '15s'");
        const receipts = manager.getRepository(StripeWebhookEvent);
        // The existing unique event ID is the durable claim. ON CONFLICT waits for
        // a competing transaction; both the claim and state commit or roll back.
        await receipts.createQueryBuilder().insert().values({
          stripeEventId: event.id, eventType: event.type, livemode: event.livemode,
          processedAt: null,
        }).orIgnore().execute();
        const receipt = await receipts.findOneOrFail({
          where: { stripeEventId: event.id }, lock: { mode: 'pessimistic_write' },
        });
        if (receipt.eventType !== event.type || receipt.livemode !== event.livemode) {
          throw new Error('Event identity conflict');
        }
        if (receipt.processedAt) return;

        const subscriptionId = this.eventSubscriptionId(event);
        if (subscriptionId) {
          const subscriptions = manager.getRepository(Subscription);
          const matches = await subscriptions.find({
            where: { stripeSubscriptionId: subscriptionId },
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          });
          if (matches.length !== 1 || !matches[0].organizationId) {
            throw new Error('An unambiguous manually approved subscription binding is required');
          }
          // Fetch AFTER locking, not before: concurrent/delayed events must not
          // commit an older fetched snapshot over a more recent reconciliation.
          const current = await this.stripe.subscriptions.retrieve(subscriptionId);
          await subscriptions.update(matches[0].id, this.reconciledState(current, matches[0]));
        }
        await receipts.update(receipt.id, { processedAt: new Date(), errorMessage: null });
      });
    } catch {
      // Do not persist/log provider payloads or silently acknowledge a failed
      // commit. Stripe retries the event; operators investigate in Stripe.
      this.logger.error('Stripe reconciliation failed; delivery not acknowledged; retry is safe');
      throw new ServiceUnavailableException('Stripe reconciliation requires retry or operator review');
    }
  }

  private stripeLivemode(): boolean {
    const key = this.configService.get<string>('STRIPE_SECRET_KEY') || '';
    if (/^(sk|rk)_live_/.test(key)) return true;
    if (/^(sk|rk)_test_/.test(key)) return false;
    throw new ServiceUnavailableException('Stripe key mode is not recognized');
  }

  private eventSubscriptionId(event: Stripe.Event): string | null {
    const referenceId = (value: unknown): string | null => {
      const id = typeof value === 'string' ? value : (value as { id?: unknown })?.id;
      if (typeof id !== 'string' || !/^sub_[a-zA-Z0-9]+$/.test(id)) throw new Error('Invalid subscription reference');
      return id;
    };
    switch (event.type) {
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        return referenceId(event.data.object);
      case 'invoice.payment_succeeded':
      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice & { subscription?: unknown };
        const reference = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
        if (invoice.parent?.type === 'subscription_details' && !reference) {
          throw new Error('Missing subscription reference');
        }
        // Standalone invoices have no subscription lifecycle to reconcile.
        return reference == null ? null : referenceId(reference);
      }
      default:
        // Refunds do not imply cancellation or entitlement changes. They remain
        // subject to the signed pilot agreement and manual operator procedure.
        return null;
    }
  }

  private reconciledState(current: Stripe.Subscription, local: Subscription): Partial<Subscription> {
    const customerId = typeof current.customer === 'string' ? current.customer : current.customer?.id;
    if (current.id !== local.stripeSubscriptionId || customerId !== local.stripeCustomerId ||
      current.livemode !== this.stripeLivemode() || !local.organizationId) {
      throw new Error('Stripe subscription binding mismatch');
    }
    if (!Object.values(SubscriptionStatus).includes(current.status as SubscriptionStatus)) {
      throw new Error('Unsupported subscription status requires operator review');
    }
    const items = current.items?.data;
    const period = items?.[0];
    const validTimestamp = (value: unknown): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 253402300800;
    if (!period || current.items.has_more ||
      !validTimestamp(period.current_period_start) || !validTimestamp(period.current_period_end) ||
      period.current_period_end <= period.current_period_start ||
      items.some(item => item.current_period_start !== period.current_period_start || item.current_period_end !== period.current_period_end) ||
      typeof current.cancel_at_period_end !== 'boolean' ||
      (current.canceled_at !== null && !validTimestamp(current.canceled_at))) {
      throw new Error('Unsupported subscription period requires operator review');
    }
    // Only billing facts change. Never adopt price/plan, metadata, user, tenant
    // or access decisions from a webhook or provider object.
    return {
      status: current.status as SubscriptionStatus,
      currentPeriodStart: new Date(period.current_period_start * 1000),
      currentPeriodEnd: new Date(period.current_period_end * 1000),
      cancelAtPeriodEnd: current.cancel_at_period_end,
      canceledAt: current.canceled_at === null ? null : new Date(current.canceled_at * 1000),
    };
  }
}
