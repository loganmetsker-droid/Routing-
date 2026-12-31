import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import Stripe from 'stripe';
import type { DataSource, EntityManager } from 'typeorm';
import { assistedPilotPlanCatalog } from '../../../../shared/contracts';
import { AuditLog } from '../../common/audit/audit-log.entity';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { assertWorkosSessionAllowed } from '../auth/workos-revocation.util';
import { AppUser } from '../organizations/entities/app-user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationMembership } from '../organizations/entities/organization-membership.entity';
import { PilotContractEvent } from '../staff-operations/entities/pilot-contract-event.entity';
import { Subscription, SubscriptionPlan, SubscriptionStatus } from './entities/subscription.entity';

export type FinanceBindingInput = {
  requestId: string;
  organizationId: string;
  ownerUserId: string;
  contractEventId: string;
  documentSha256: string;
  plan: 'starter' | 'professional';
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  confirmation?: string;
};

type Staff = { userId: string; authSessionId: string; proofId?: string };
type Authorize = (manager: EntityManager) => Promise<Staff>;
type Action = 'preview' | 'confirm' | 'inspect';
type Period = { start: number; end: number };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionDigest = (staff: Staff) => digest(JSON.stringify([staff.authSessionId, staff.proofId ?? null]));
const lowerUuid = (id: unknown) => typeof id === 'string' && isUUID(id) && id.toLowerCase() === id;
const sha = /^[a-f0-9]{64}$/;
const entityType = 'assisted_subscription_binding';
const previewAction = 'subscription.binding_preview';
const linkedAction = 'subscription.binding_linked';
const windowMs = 5 * 60_000;

/** Out-of-band review pins this exact tuple, never an email or mutable Stripe metadata. */
export function financeOrderDigest(input: FinanceBindingInput) {
  return digest(JSON.stringify(['assisted-subscription-v1', input.requestId, input.organizationId,
    input.ownerUserId, input.contractEventId, input.documentSha256, input.plan,
    input.stripeCustomerId, input.stripeSubscriptionId]));
}

function validate(action: Action, input: FinanceBindingInput) {
  const fields = ['requestId', 'organizationId', 'ownerUserId', 'contractEventId', 'documentSha256',
    'plan', 'stripeCustomerId', 'stripeSubscriptionId'];
  if (action === 'confirm') fields.push('confirmation');
  if (!['preview', 'confirm', 'inspect'].includes(action) || !input ||
      Object.keys(input).some(key => !fields.includes(key)) ||
      !fields.every(key => typeof input[key] === 'string') ||
      ![input.requestId, input.organizationId, input.ownerUserId, input.contractEventId].every(lowerUuid) ||
      !sha.test(input.documentSha256) || !['starter', 'professional'].includes(input.plan) ||
      !/^cus_[A-Za-z0-9]{1,100}$/.test(input.stripeCustomerId) ||
      !/^sub_[A-Za-z0-9]{1,100}$/.test(input.stripeSubscriptionId) ||
      (action === 'confirm' && !sha.test(input.confirmation))) {
    throw new BadRequestException('Exact reviewed Finance binding required');
  }
}

// Only the existing, full-price, single licensed monthly subscription is supported.
// Do not infer collected cash or access rights from an active subscription.
function periodFor(sub: Stripe.Subscription, input: FinanceBindingInput, priceId: string, cents: number): Period {
  const item = sub?.items?.data?.[0];
  const price = item?.price;
  const empty = (value: unknown) => Array.isArray(value) && value.length === 0;
  const now = Date.now() / 1000;
  if (sub?.id !== input.stripeSubscriptionId || sub.customer !== input.stripeCustomerId ||
      sub.livemode !== false || sub.status !== 'active' || sub.currency !== 'usd' ||
      sub.cancel_at_period_end !== false || sub.cancel_at !== null || sub.canceled_at !== null ||
      sub.pause_collection !== null || sub.pending_update !== null || sub.schedule !== null ||
      sub.on_behalf_of || sub.transfer_data || sub.application_fee_percent != null ||
      !empty(sub.discounts) || !Array.isArray(sub.items?.data) || sub.items.has_more !== false ||
      sub.items.data.length !== 1 || item?.quantity !== 1 || !empty(item.discounts) ||
      price?.id !== priceId || price.active !== true || price.livemode !== false ||
      price.type !== 'recurring' || price.currency !== 'usd' || price.unit_amount !== cents ||
      (price.unit_amount_decimal != null && Number(price.unit_amount_decimal) !== cents) ||
      price.billing_scheme !== 'per_unit' || price.transform_quantity ||
      price.recurring?.interval !== 'month' || price.recurring.interval_count !== 1 ||
      price.recurring.usage_type !== 'licensed' ||
      !Number.isSafeInteger(item.current_period_start) || item.current_period_start <= 0 ||
      item.current_period_start > now || !Number.isSafeInteger(item.current_period_end) ||
      item.current_period_end <= now || item.current_period_end >= 253402300800) {
    throw new ConflictException('Stripe facts do not match the reviewed recurring order');
  }
  return { start: item.current_period_start, end: item.current_period_end };
}

/** Server-only staging tool. Never reachable through the customer billing resolver. */
export class FinanceBindingService {
  constructor(private readonly db: DataSource, private readonly config: ConfigService,
    private readonly injectedStripe?: Stripe) {}

  private settings(input: FinanceBindingInput) {
    const get = (key: string) => this.config.get<string>(key) || '';
    const operatorId = get('TROVAN_OPERATOR_ORGANIZATION_ID');
    const accountId = get('TROVAN_FINANCE_STRIPE_ACCOUNT_ID');
    const secret = get('STRIPE_SECRET_KEY');
    const priceId = get(input.plan === 'starter' ? 'STRIPE_PRICE_LAUNCH' : 'STRIPE_PRICE_SCALE');
    const cents = assistedPilotPlanCatalog.find(p => p.plan === input.plan)?.monthlyPriceUsd * 100;
    const allowed = get('TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS').split(',').map(id => id.trim()).filter(Boolean);
    if (get('TROVAN_FINANCE_BINDING_ENABLED') !== 'true' || get('TROVAN_REVENUE_TERMS_ENABLED') !== 'true' ||
        get('SELF_SERVE_BILLING_ENABLED') !== 'false' || !/^(sk|rk)_test_[A-Za-z0-9]+$/.test(secret) ||
        !/^acct_[A-Za-z0-9]+$/.test(accountId) || !/^price_[A-Za-z0-9]+$/.test(priceId) ||
        !lowerUuid(operatorId) || !allowed.length || !Number.isSafeInteger(cents) || cents <= 0) {
      throw new ServiceUnavailableException('Protected test-mode Finance binding is not configured');
    }
    const order = financeOrderDigest(input);
    if (operatorId === input.organizationId || get('TROVAN_FINANCE_BINDING_ORDER_SHA256') !== order) {
      throw new ForbiddenException('Order is not approved for this rehearsal');
    }
    const binding = digest(JSON.stringify([order, operatorId, accountId, 'test', priceId, cents]));
    return { operatorId, accountId, secret, priceId, cents, allowed, binding };
  }

  private async authorizeFinance(manager: EntityManager, staff: Staff,
    operatorId: string, allowed: string[]) {
    if (!lowerUuid(staff?.userId) || !lowerUuid(staff?.authSessionId)) {
      throw new ForbiddenException('Verified Staff session required');
    }
    const lock = { mode: 'pessimistic_read' as const };
    const user = await manager.findOne(AppUser, { where: { id: staff.userId }, lock });
    const session = await manager.findOne(AuthSession, { where: { id: staff.authSessionId, userId: staff.userId }, lock });
    if (!user?.isActive || user.authProvider !== 'workos' || !user.externalId || !allowed.includes(user.externalId) ||
        !session || session.revokedAt || session.organizationId !== operatorId || session.authProvider !== 'workos') {
      throw new ForbiddenException('Current Finance approver required');
    }
    await assertWorkosSessionAllowed(manager, session, user);
  }

  private async verifyOrder(manager: EntityManager, input: FinanceBindingInput, cents: number) {
    const { organizationId, ownerUserId } = input;
    const lock = { mode: 'pessimistic_read' as const };
    const owner = await manager.findOne(AppUser, { where: { id: ownerUserId }, lock });
    const membership = await manager.findOne(OrganizationMembership, {
      where: { userId: ownerUserId, organizationId }, lock,
    });
    const latest = await manager.findOne(PilotContractEvent, {
      where: { organizationId }, order: { effectiveAt: 'DESC' }, lock,
    });
    if (!owner?.isActive || owner.authProvider !== 'workos' || !owner.externalId ||
        membership?.role !== 'OWNER' || !Array.isArray(membership.roles) || !membership.roles.includes('OWNER') ||
        latest?.id !== input.contractEventId || latest.kind !== 'contract' || latest.effectiveAt.getTime() > Date.now() ||
        latest.documentSha256 !== input.documentSha256 || latest.monthlyBaseCents !== cents ||
        latest.recurringDiscountCents !== 0) {
      throw new ConflictException('Fleet owner or current signed terms do not match');
    }
  }

  async run(action: Action, input: FinanceBindingInput, authorize: Authorize,
    beforeCommit?: (manager: EntityManager) => Promise<void>,
    finish?: (manager: EntityManager) => Promise<void>) {
    validate(action, input);
    const settings = this.settings(input);
    const { operatorId, accountId, priceId, cents, binding } = settings;
    const { organizationId, ownerUserId, requestId, stripeCustomerId, stripeSubscriptionId, plan } = input;
    const review = { requestId, organizationId, ownerUserId, contractEventId: input.contractEventId,
      plan, accountId, priceId, mode: 'test' as const, monthlyAmountCents: cents, currency: 'usd' };
    const readback = (row: Subscription, receiptId: string) => ({
      ...review, status: 'linked' as const, receiptId, subscriptionId: row.id,
      subscriptionStatus: row.status, currentPeriodStart: row.currentPeriodStart.toISOString(),
      currentPeriodEnd: row.currentPeriodEnd.toISOString(), cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    });
    const request = { entityId: requestId, entityType, actorType: 'trovan_operator', source: 'staff_operations' };
    const facts = { binding, plan, contractEventId: input.contractEventId, monthlyAmountCents: cents, mode: 'test' };
    const bindings = (manager: EntityManager) => manager.getRepository(Subscription).createQueryBuilder('s')
      .where([{ organizationId }, { stripeCustomerId }, { stripeSubscriptionId }])
      .orderBy('s.id', 'ASC').limit(2).setLock('pessimistic_read').getMany();
    const storedBinding = (rows: Subscription[], id: unknown, inserted?: Period) => {
      const [row] = rows;
      // A later signed webhook may change lifecycle fields, never binding identity.
      if (rows.length !== 1 || row.id !== id || row.organizationId !== organizationId ||
          row.stripeCustomerId !== stripeCustomerId || row.stripeSubscriptionId !== stripeSubscriptionId ||
          row.userId !== ownerUserId || row.plan !== plan ||
          (inserted && (row.status !== SubscriptionStatus.ACTIVE || row.cancelAtPeriodEnd !== false ||
            row.canceledAt !== null || row.currentPeriodStart.getTime() !== inserted.start * 1000 ||
            row.currentPeriodEnd.getTime() !== inserted.end * 1000))) {
        throw new ConflictException('Stored binding requires operator review');
      }
      return row;
    };
    const previewDigest = (preview: AuditLog, actorId: string) => {
      const { start, end, expiresAt, confirmationHash, session } = preview?.newValue ?? {};
      const expected = { ...facts, start, end, expiresAt, confirmationHash, session };
      if (!preview || preview.actorId !== actorId || preview.organizationId !== organizationId ||
          preview.previousValue !== null || !Number.isSafeInteger(start) || Number(start) <= 0 ||
          !Number.isSafeInteger(end) || Number(end) <= Number(start) || !Number.isSafeInteger(expiresAt) ||
          typeof confirmationHash !== 'string' || !sha.test(confirmationHash) ||
          typeof session !== 'string' || !sha.test(session) || !isDeepStrictEqual(preview.newValue, expected)) {
        throw new ConflictException('Finance preview receipt is incomplete or inconsistent');
      }
      // Use the known field order rather than relying on the JSONB key order.
      return digest(JSON.stringify([preview.id, actorId, expected]));
    };
    type Verified = { staff: Staff; period: Period };
    const check = async (manager: EntityManager, verified?: Verified) => {
      await manager.query("SET LOCAL lock_timeout = '5s'");
      await manager.query("SET LOCAL statement_timeout = '15s'");
      // Serialize absent-row checks between competing assisted requests. No table-wide
      // lock or interference with regular reconciliation; self-service creation is off.
      if (verified) {
        for (const key of [requestId, stripeCustomerId, stripeSubscriptionId]) {
          await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['assisted-binding:' + key]);
        }
      }
      // Let the Staff guard lock revocations and both organizations in its standard
      // order before rechecking the terms writer's fleet lock and Finance session.
      const staff = await authorize(manager);
      const fleet = await manager.findOne(Organization, {
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      const current = this.settings(input);
      await this.authorizeFinance(manager, staff, operatorId, current.allowed);
      if (!fleet || staff.userId === ownerUserId || current.binding !== binding ||
          (verified && (verified.staff.userId !== staff.userId || sessionDigest(verified.staff) !== sessionDigest(staff)))) {
        throw new ForbiddenException('Finance approval context changed');
      }
      await this.verifyOrder(manager, input, cents);
      const audit = manager.getRepository(AuditLog);
      const previous = await audit.findOneBy({ ...request, action: linkedAction }) ??
        await audit.findOne({ where: { ...request, action: previewAction }, order: { createdAt: 'DESC' } });
      if (previous && (previous.organizationId !== organizationId || previous.actorId !== staff.userId ||
          previous.newValue?.binding !== binding)) {
        throw new ConflictException('Binding request was already used');
      }
      const rows = await bindings(manager);
      if (previous?.action === linkedAction) {
        const row = storedBinding(rows, previous.newValue?.subscriptionId);
        if (action === 'confirm' && previous.newValue?.confirmationHash !== digest(input.confirmation)) {
          throw new ConflictException('Confirmation differs from original receipt');
        }
        return { staff, result: readback(row, previous.id), linkValue: previous.newValue };
      }
      if (action === 'inspect') throw new NotFoundException('No confirmed binding');
      if (rows.length) throw new ConflictException('Existing subscription requires operator review');
      if (action === 'confirm' && (previous?.action !== previewAction ||
          previous.newValue?.confirmationHash !== digest(input.confirmation) ||
          previous.newValue?.session !== sessionDigest(staff) ||
          !Number.isSafeInteger(previous.newValue?.expiresAt) || Number(previous.newValue?.expiresAt) <= Date.now())) {
        throw new ConflictException('Fresh Finance preview and confirmation required');
      }
      const previewHash = action === 'confirm' ? previewDigest(previous, staff.userId) : undefined;
      if (!verified) return { staff };
      const { start, end } = verified.period;
      if (end <= Date.now() / 1000) throw new ConflictException('Stripe period expired');
      const log = { ...request, organizationId, actorId: staff.userId };
      if (action === 'preview') {
        const confirmation = randomBytes(32).toString('hex');
        const expiresAt = Date.now() + windowMs;
        const previewId = randomUUID();
        const previewValue = { ...facts, start, end, expiresAt,
          confirmationHash: digest(confirmation), session: sessionDigest(staff) };
        await audit.insert({ ...log, id: previewId, action: previewAction, createdAt: () => 'clock_timestamp()',
          newValue: previewValue });
        return { staff, previewId, previewValue,
          result: { ...review, status: 'preview' as const, confirmation, expiresAt, start, end } };
      }
      if (previous.newValue.start !== start || previous.newValue.end !== end) {
        throw new ConflictException('Subscription changed; refresh Finance preview');
      }
      const row = await manager.save(Subscription, { organizationId, userId: ownerUserId, stripeCustomerId,
        stripeSubscriptionId, plan: plan as SubscriptionPlan, status: SubscriptionStatus.ACTIVE,
        currentPeriodStart: new Date(start * 1000), currentPeriodEnd: new Date(end * 1000), cancelAtPeriodEnd: false });
      const linkValue = { ...facts, subscriptionId: row.id, previewId: previous.id,
        previewHash, confirmationHash: digest(input.confirmation) };
      const receipt = await audit.save({ ...log, action: linkedAction, newValue: linkValue });
      return { staff, linkValue, inserted: verified.period, expiresAt: Number(previous.newValue.expiresAt),
        result: readback(row, receipt.id) };
    };
    const transaction = (verified?: Verified) => this.db.transaction('READ COMMITTED', async manager => {
      const result = await check(manager, verified);
      await beforeCommit?.(manager);
      const saved = result.result;
      const audit = manager.getRepository(AuditLog);
      // INSERT RETURNING cannot see subsequent changes by database triggers.
      // Check the persisted preview, link and subscription before returning success.
      if (saved?.status === 'preview') {
        const preview = await audit.findOneBy({ ...request, id: result.previewId, action: previewAction });
        if (!preview || preview.actorId !== result.staff.userId || preview.organizationId !== organizationId ||
            preview.previousValue !== null || !isDeepStrictEqual(preview.newValue, result.previewValue)) {
          throw new ConflictException('Finance preview receipt is incomplete or inconsistent');
        }
      } else if (saved?.status === 'linked') {
        const row = storedBinding(await bindings(manager), saved.subscriptionId, result.inserted);
        if (!isDeepStrictEqual(readback(row, saved.receiptId), saved)) {
          throw new ConflictException('Stored binding requires operator review');
        }
        const [link, duplicate] = await audit.find({ where: { ...request, action: linkedAction }, take: 2 });
        const previewId = link?.newValue?.previewId;
        const preview = lowerUuid(previewId) ? await audit.findOneBy({
          ...request, id: String(previewId), action: previewAction,
        }) : null;
        const previewHash = previewDigest(preview, result.staff.userId);
        const expected = { ...facts, subscriptionId: saved.subscriptionId, previewId, previewHash,
          confirmationHash: preview.newValue.confirmationHash };
        if (duplicate || !link || link.id !== saved.receiptId || link.actorId !== result.staff.userId ||
            link.organizationId !== organizationId || link.previousValue !== null ||
            !isDeepStrictEqual(link.newValue, result.linkValue) || !isDeepStrictEqual(link.newValue, expected)) {
          throw new ConflictException('Finance receipt is incomplete or inconsistent');
        }
      }
      await finish?.(manager);
      if (verified && (verified.period.end <= Date.now() / 1000 ||
          (saved?.status === 'preview' && saved.expiresAt <= Date.now()) ||
          (result.inserted && result.expiresAt <= Date.now()))) {
        throw new ConflictException('Finance preview expired during confirmation');
      }
      return result;
    });

    const existing = await transaction();
    if (existing.result) return existing.result;
    const stripe = this.injectedStripe ?? new Stripe(settings.secret, {
      apiVersion: '2026-02-25.clover', timeout: 5000, maxNetworkRetries: 0,
    });
    let sub: Stripe.Subscription;
    let customer: Stripe.Customer | Stripe.DeletedCustomer;
    try {
      const account = await stripe.accounts.retrieve();
      if (account?.id !== accountId) throw new Error('Wrong Stripe account');
      sub = await stripe.subscriptions.retrieve(stripeSubscriptionId);
      customer = await stripe.customers.retrieve(stripeCustomerId);
    } catch {
      throw new ServiceUnavailableException('Stripe subscription could not be verified');
    }
    // Empty subscription discounts can still inherit a discount from the customer.
    if (customer?.object !== 'customer' || customer.id !== stripeCustomerId ||
        customer.deleted !== undefined || !('livemode' in customer) || customer.livemode !== false ||
        customer.discount !== null) {
      throw new ConflictException('Stripe customer does not match the reviewed full-price order');
    }
    return (await transaction({ staff: existing.staff, period: periodFor(sub, input, priceId, cents) })).result;
  }
}
