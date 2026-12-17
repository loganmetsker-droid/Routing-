# Trovan owner policy: suspension, support access, and revenue display

Date: 2026-09-29. Scope: assisted paid pilots. This records the owner's answers and separates them from implementation proposals. It does not enable a feature or establish hosted proof.

## D02 — Service suspension

**Owner decision:** A suspended customer's queued sends and public tracking links stop. After reactivation, neither old sends nor old public links resume automatically. The earlier decision to block all customer sign-in during suspension remains in force.

Implementation contract:

- Stop new and queued auto-dispatch, customer notifications, and link issuance once suspension commits. Preserve jobs, routes, and delivery history for review; do not replay old work on reactivation. An operator/customer must initiate new eligible work after reactivation.
- Deny existing public tracking links while suspended and permanently revoke those issued before suspension. A reactivated organization may issue **new** links; old tokens must never regain live or summary access to that customer.
- An external provider may already have accepted a send before suspension commits. Retain its real receipt and do not claim it was unsent or recallable. Serialize the last authorization check with the suspension transition and treat an uncertain provider result as uncertain, never as permission to retry automatically.
- Keep Trovan staff access to its own control plane. The suspended customer must not regain access through a stale session, API key, socket, or support capability.

**Implementation status (2026-10-28):** existing sign-in/session/API-key/socket and queued `assign-to-route` checks are local only. Route publication, the direct dispatch route-start path, and the separate route-run dispatch/start methods take the organization lock and reject suspended service before route/job/vehicle writes. Public tracking checks that lock for issuance and reads; suspension atomically stops all issued links, including frozen summaries, and reactivation permits only new links. Legacy stateless tokens are rejected because they cannot be durably revoked. Customer notifications reserve a durable attempt before a provider call, recheck service status/version while holding the organization lock through a bounded call, and never automatically retry a one-time event with an uncertain outcome. `UNKNOWN`/legacy `PENDING` attempts are counted separately from confirmed failures in the customer diagnostics. The minute-based auto-dispatch query now excludes suspended organizations and durably held jobs. Both suspension and reactivation atomically hold existing unassigned pending/unscheduled jobs, so reactivation does not silently replay them; an explicit customer-triggered run can select held jobs only after service is active. Isolated PostgreSQL tests cover fresh-connection queue holds, tenant separation, transition rollback, migration up/down, and both suspension-first and route-run-first lock ordering; the database-enabled backend suite passed 859 tests across 121 files. Hosted provider receipts, exact-SHA staging suspension exercise, and a hosted concurrency check remain open. An already-started optimizer request may finish after suspension, but the existing route/job persistence guard denies its commit. No hosted suspension or production service-off claim follows from this local proof.

## D04 — Trovan support access

**Owner direction:** Trovan-authorized staff may enter a customer workspace without customer approval and make changes with full audit. The owner delegated the action selection to engineering. The following is a proposed pilot allowlist, not an enabled broad impersonation role:

1. View the target customer's operational workspace for diagnosis, with payment instruments, secrets, access codes, and raw proof files excluded or separately permissioned.
2. Correct a customer's name/contact record and an unstarted job's descriptive fields through explicit tenant-scoped actions.
3. Adjust a not-yet-dispatched driver/vehicle assignment only through the existing dispatch validation path; annotate and acknowledge an operational exception through its existing lifecycle path.

Each action needs the existing 15-minute, reasoned, original-staff-login-bound support capability; a persistent target/expiry banner and exit; a confirmation for writes; and an atomic, sanitized before/after audit. No customer JWT or generic OWNER membership. No support-session access to billing/refunds/credits, service toggles, users/roles/SSO, API keys/webhooks, deletion/export, historical telemetry, completed jobs, or bypasses of route-quality/publish guards. An action without an explicit endpoint and negative tests stays disabled. The existing name correction remains default-disabled. An independent security contract review is required before workspace entry or additional writes are enabled.

## D05 — Money shown in the staff dashboard

**Owner direction:** MRR is contracted monthly recurring run rate, collections appear separately, and trials are called **approved evaluations**. Refunds and credits require approval. These dashboard measures are operational metrics, not GAAP revenue recognition or tax advice.

Proposed exact definitions for the first USD-only pilot dashboard:

- **Contracted MRR:** the monthly normalized recurring subscription amount in an approved, effective pilot order, net of ongoing recurring discounts. Exclude tax, one-time setup fees, usage charges, unpaid evaluations, and terminated contracts. An open or failed invoice may still leave contracted MRR intact, but its customer must not be labeled paid. Show the amount as contracted, not collected.
- **ARR:** 12 × contracted MRR. It is a run-rate indicator, not cash received or a forecast of guaranteed payment.
- **Collected recurring:** verified paid recurring invoice amounts in USD, excluding sales tax and one-time lines, less verified refunds of those recurring payments. Approved one-time credits reduce the invoice amount due/collected, not the underlying contracted MRR; an ongoing recurring credit/discount reduces MRR while effective. Do not count an unpaid invoice, authorization, pending payment, or unverified local subscription row as collected.
- **Customer counts:** separately show approved evaluations, active contracted customers, customers with a verified paid invoice, and past-due/unpaid customers. Never infer a payment from a trial/evaluation or active subscription status.
- **Currency:** do not sum unlike currencies or invent an exchange rate. Mark non-USD contracts/invoices as needing a reviewed conversion policy and exclude them from USD totals until that policy exists.

Approval means a recorded founder/finance approver authorizes a specific refund or credit request before a separate execution step; only a verified Stripe result changes collected figures. Customer-workspace support sessions cannot approve or execute either. The source of signed-order effective dates, exact discount/credit classification, and approver role still need a reviewed data contract before a live MRR API is enabled.
