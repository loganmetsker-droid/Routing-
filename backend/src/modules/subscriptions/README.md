# Assisted-Pilot Billing

Trovan's pilot release uses Stripe invoices/subscriptions created by an approved operator. Public card entry and automatic entitlement changes are disabled.

## Canonical plans

Database enum keys remain unchanged:

| Internal key | Public name | Price | Activation |
| --- | --- | --- | --- |
| `starter` | Launch | $399/month | Manual approval |
| `professional` | Scale | $899/month | Manual approval |
| `enterprise` | Enterprise | Custom | Signed order form |

The catalog lives in `shared/contracts/index.ts` and is consumed by the backend and frontend. Do not duplicate prices in UI code.

## Configuration

```bash
SELF_SERVE_BILLING_ENABLED=false
STRIPE_SECRET_KEY=sk_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_LAUNCH=price_...
STRIPE_PRICE_SCALE=price_...
```

`SELF_SERVE_BILLING_ENABLED` must remain `false` for the assisted-pilot release. While it is false, both `POST /subscriptions/subscribe` and customer `POST /subscriptions/:id/cancel` return HTTP 403; cancellation is handled by Trovan under the signed order form. Enterprise has no public price ID.

## Approved pilot procedure

1. Approve the customer and execute the pilot order form.
2. Create the Stripe customer, invoice, or subscription in the Stripe dashboard using the matching Launch or Scale price.
3. Record the Stripe identifiers through the protected operator workflow.
4. Verify the signed agreement, payment state, organization, plan, seats, and access before enabling the customer.
5. Exercise successful payment, failed payment, period-end cancellation, and refund handling in Stripe test mode before production.

Cancellation is effective at the current billing-period end. Refunds follow the signed pilot agreement.

## Webhook events

- `invoice.payment_succeeded`
- `invoice.payment_failed`
- `customer.subscription.updated`
- `customer.subscription.deleted`

Webhook signature verification is mandatory. Keep all Stripe secrets in the provider or deployment secret store and never in source control or chat.

## Reconciliation contract (S5, September 15, 2026)

These events are triggers to retrieve the **current** Stripe subscription. An invoice-success event does not mean the subscription is now active, and an older invoice failure does not necessarily make it past due. Stripe does not guarantee delivery order: [webhook guidance](https://docs.stripe.com/webhooks#event-ordering).

- The existing unique `stripe_webhook_events.stripe_event_id` is claimed inside a PostgreSQL transaction. The subscription update and processed receipt commit together. A concurrent duplicate waits, then sees the committed receipt. A failure rolls back both; the endpoint returns HTTP 503 for retry.
- The subscription row is locked before the provider read. Different event IDs for the same subscription therefore cannot commit stale fetched snapshots out of order. Period-end cancellation takes the same row lock.
- No event creates a subscription, grants access, adopts a Stripe metadata tenant/user, or changes the manually approved plan. Exactly one local subscription with a nonempty organization and matching Stripe customer is required. Unbound/duplicate records need operator review. This packet does not create an operator binding UI/API; a reviewed, authenticated onboarding/binding procedure remains a hosted acceptance prerequisite.
- The configured `sk_test_`/`rk_test_` or `sk_live_`/`rk_live_` key determines the allowed mode. Event and retrieved object must match. Connected-account/organization-context events are rejected; Stripe Connect is not enabled by this packet. Do not swap Stripe accounts on a database with existing bindings.
- Current billing periods come from subscription items (the current API format). All items must have the same valid start/end and the response must not be truncated. Mixed-period subscriptions and statuses outside the existing local enum (including `paused`) fail without changing prior facts. Supporting them requires a separately approved contract, not an inferred mapping.
- `canceledAt` reflects Stripe's `canceled_at`, which can represent the cancellation request time rather than the effective service end. `cancelAtPeriodEnd` and `currentPeriodEnd` retain their separate meanings.
- Refund and other unrelated events receive a processed receipt but do not change subscription status or entitlements. Standalone invoices likewise have no subscription lifecycle to update. Refund approval/execution remains manual under the signed pilot agreement.
- Provider requests have a five-second timeout and no SDK retries. Webhook transaction lock waits are capped at five seconds; individual SQL statements at fifteen seconds. Failed remote reads/commits are not acknowledged. No payload/SDK error text is persisted or logged. Review sanitized failure logs and Stripe delivery history; redeliver failed events only after resolving the cause.
- If a cancellation succeeds at Stripe but the local transaction fails, the request is not reported as successful. Retry the same period-end cancellation intent or redeliver the signed subscription update; do not compensate with a second unrelated billing action.

Existing processed receipts are not reprocessed automatically. Pre-release operators must reconcile historically stale rows with current test/provider objects under a reviewed procedure. No historical replay, provider request, real charge/refund or entitlement change was performed during implementation. Verify provider retries, account ownership, test invoices/payment failure/cancellation/refund and real authenticated readback in authorized staging before promotion.
