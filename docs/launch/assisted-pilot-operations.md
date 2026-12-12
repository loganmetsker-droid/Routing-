# Assisted-Pilot Operations Gate

Status: evidence required before the first paid onboarding.

Local dependency refresh (2026-10-28): `npm ci`, backend/customer/staff builds, frontend lint, 198 frontend tests, 934 database-enabled backend tests, 5 P0 real-stack checks, routing-service tests, release-script tests, and staff artifact boundary pass at their recorded checkpoints. The full installed-Chrome suite passed 407 tests with 33 conditional skips and zero failures, including the three approved-evaluation Overview cases and seven local-only support-session cases. The staff browser run used explicit local support UI/write preview flags; production builds reject those flags. Production npm audit has zero critical/high findings and two moderate findings. Conditional browser skips and all local results leave hosted, security, recovery, and legal gates open.

## Ownership and support

- Launch owner: **Logan Metsker**
- Support target: best effort, initial response within one business day
- Uptime: no contractual SLA
- Notifications: email and in-app only; SMS disabled
- Escalation: the launch owner owns acknowledgement, customer communication, rollback, and incident closure

If the legal owner name or operator contact differs, correct this document before production promotion.

## Provider setup evidence

- WorkOS redirect/logout URLs, test user, session expiry, logout, and revocation
- Postmark verified sender, SPF/DKIM, operator reply-to, delivery activity, bounce webhook/alert, and acknowledgement
- R2 bucket access, proof upload/download, persistence after deployment, recovery/versioning check
- Stripe test-mode Launch/Scale prices, signed-order-form workflow, invoice/subscription, failed payment, period-end cancellation, and refund procedure
- Render failure notification and authenticated scheduled health smoke
- Outbound-webhook test receiver with signature, replay, response cap, redirect, DNS, and private-network rejection evidence
- Mapbox geocoding with representative address accuracy and bounded-failure evidence
- Contracted road-matrix service with representative urban/suburban benchmarks and solution provenance showing no fallback
- Error-monitoring receiver with a redacted backend exception, authenticated frontend exception, alert delivery, and acknowledgement

DMARC may remain in monitoring for the pilot. Move to quarantine only after at least two weeks of clean aggregate reports.

## Customer notification reconciliation

Suspension stops new customer notification provider calls after its organization lock commits. Reactivation does not replay old skipped or unconfirmed sends. A provider call that began before suspension may already be accepted; preserve its returned message ID and never describe it as recalled. Notification diagnostics count `UNKNOWN` and legacy `PENDING` separately from confirmed `FAILED`. For an unconfirmed attempt, compare its organization, event, recipient, creation time, and any provider message ID against Postmark's delivery activity before any operator-initiated new communication. A timeout, connection loss, server error, or missing provider receipt is **not** proof that the customer received nothing; do not automatically retry it. This is locally tested behavior only. Staging must demonstrate a real Postmark receipt and suspension race before this gate is green.

Auto-dispatch is separate from notification delivery. Suspension and reactivation now place existing unassigned pending/unscheduled jobs on a durable auto-dispatch hold. These jobs retain their lifecycle state and must be explicitly selected through a new customer-triggered dispatch action after reactivation; do not clear the hold or assume the cron will resume them. New jobs created after reactivation remain eligible. A worker that selected a job immediately before suspension may have an optimizer request in flight, but route/job writes are blocked after suspension commits. Verify the hold and this race against the exact hosted release SHA before enabling paid customer operations.

Local route-start hardening (2026-11-13): the minute worker and its manual trigger create plans only; `routesCreated` counts plans and `routesStarted` remains zero. They do not select a driver or mark a vehicle/job in progress. Both route-start APIs now reject unready routes, and the legacy start path requires an active same-organization driver, owned vehicle, and at least one job. The route-run path also checks stops and open exceptions. The disposable database gate passed fresh-connection rejection and valid-start tests; hosted release-SHA verification remains required before paid operations.

Telemetry ingestion now locks the customer organization and rechecks service status in the same transaction as the location write. The disposable PostgreSQL race test proves that a suspension holding the organization lock wins over an in-flight location event, leaving both telemetry history and the vehicle's current position unchanged. Route completion and reassignment use the route-run organization/route transaction boundary; assignment history commits with the route change. Stop arrival, service, failure, rescheduling, and notes commit their stop/event/related-exception writes together under the same service-off lock. Signature capture, file proof, and proof-decision records now also serialize with suspension; proof and event database writes commit together, and a file storage call cannot start after suspension wins the organization lock. Route message creation/read receipts and manual exception creation/resolution now use the organization and route lock in their persistence transaction; real PostgreSQL races prove suspension-first denial and fresh-connection readback, including route/stop integrity. This is local proof only. File object storage is not part of the PostgreSQL transaction: every new file upload now commits an exact object-key intent before the provider write, and proof/event/intent completion commit together. Known-success uploads with failed persistence receive guarded cleanup. Ambiguous storage outcomes and process crashes leave a discoverable pending intent for operator reconciliation; hosted R2 behavior remains unverified. Remaining stop mutation paths need a separate service-off inventory; hosted socket/suspension behavior remains a staging gate.

The local routing-service matrix tests now reject an enabled hosted estimate fallback and a zero-travel matrix for distinct points; the full Python suite is a source-level gate only. Before accepting paid routes, record an authenticated two-point readiness result, provider outage and recovery, representative urban/suburban optimized routes, their retained road-network provenance, and Mapbox address checks against the actual staging services. No contracted provider or Mapbox accuracy claim follows from the local tests alone.

The R2 staging smoke exercises a synthetic object write, byte-verified read, delete, re-upload from captured bytes, and cleanup. Its `r2-byte-roundtrip` result is **not** object-version or backup recovery evidence. Keep the separate R2 recovery gate open until a provider-native version/backup recovery and its retention/lifecycle policy are approved and measured with a synthetic object. Locally, a known-success proof upload followed by a failed database transaction checks the primary database for the exact URI and deletes the uniquely owned object only when no reference exists; ambiguous commit, unavailable readback, or failed cleanup produces an operator-review error and preserves a potentially referenced object. A pending intent is **not** proof that an object exists, is unreferenced, or is safe to delete. Prove the known-failure and unknown-result paths against hosted R2 before accepting customer proof data.

### Pending proof upload reconciliation

The `proof_upload_intents` table records a unique organization/stop/key/URI before storage is called. Successful proof and event persistence settles the intent as `completed` in the same transaction; confirmed local cleanup settles it as `cleaned`. A lost provider response, process exit, denied second service-off check, or unconfirmed cleanup leaves a `pending` row. No pending row is exposed as a customer proof.

Run `npm run proofs:review-pending-uploads --workspace=backend -- --limit 50 --minimum-age-minutes 60` only against the reviewed environment's primary database. The command is read-only and bounded to 100 results; it uses database time, checks exact proof-URI references and key ownership, and prints a URI hash rather than the key or filename. Add `--check-storage` only when the environment's proof-storage credentials are configured and an operator intends to make read-only exact-object `HEAD`/local-stat checks. `present` and `absent` are observed states; `unavailable` is an unknown provider result, `skipped_invalid_ownership` needs investigation, and `not_checked` means no storage probe was requested. The report also flags a proof reference whose tenant/stop does not match the intent. For each pending attempt, retain the attempt ID and report, inspect the exact key and object in the protected provider console, and recheck the exact proof reference on a fresh primary connection. Never infer absence from a timeout or delete a referenced, mismatched-scope, recently active, or unverified object.

The separate, default-disabled `POST /api/staff/proof-upload-intents/{attemptId}/settle` path is for an approved Trovan WorkOS operator only. Before use, an independent security reviewer must approve the endpoint, hosted R2 behavior and the named `TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS` allowlist; only then may the launch owner enable `TROVAN_PROOF_RECONCILIATION_ENABLED=true`. Do not use a customer support-session capability. Review an intent older than 60 minutes with `--check-storage`, record its `attemptId`, `uriSha256`, observed `providerObjectPresence`, and a specific reason, then submit only `expectedUriSha256`, `expectedPresence` (`present` or `absent`), and `reason` in the authenticated staff request. The endpoint rechecks the exact global proof reference, tenant/key ownership, age, and storage presence while holding the organization and intent locks. A confirmed present orphan is deleted and checked absent before the intent/audit transaction commits; a confirmed absent orphan is settled without deletion. A changed, referenced, unavailable, fresh, or uncertain result leaves the intent pending and requires new review. A lost response after deletion may leave a pending intent with an absent object; review again and explicitly settle it as absent. The audit records actor, staff session, reason, hash and provider outcome, not the object key. No automatic stale-object deletion exists. Hosted WorkOS/R2 negative tests and independent security remain open launch gates.

The settlement transaction also rechecks and locks the exact active WorkOS staff login and both operator allowlists after the customer-organization lock but before accessing proof storage. Revocation committed first denies the deletion; a revocation started after this check waits for the audited settlement to finish. This ordering is locally PostgreSQL-tested only. A slow provider check can hold that login lock, so test latency and revocation behavior against hosted R2 before enabling the endpoint.

The scheduled production monitor now requires a repository Actions secret named `PRODUCTION_ROUTING_SERVICE_INTERNAL_TOKEN` to call the routing service's authenticated `/health/readiness` in addition to its public `/health`. Set it to the hosted routing service's internal token in GitHub without copying the value into this repo, then verify a scheduled run fails during an isolated matrix outage and alerts the named launch owner. A green workflow source test does not prove the secret, alert routing, or live outage response is configured.

## Pilot funnel and event ownership

Trovan records first-party audit events for login, job import, route-draft generation, route publication, dispatch, proof capture, lead submission, and scheduled cancellation. The launch owner owns weekly funnel review and removal of synthetic/test events. These records are operational evidence, not a consent-free third-party behavioral analytics feed. Set and approve the audit retention period before accepting customer data; until then, do not publish conversion or adoption claims based on the events.

## Legacy route quality

Legacy routes without retained, verified road-network optimizer evidence are read/review only. Do not publish, assign, dispatch, or start them, and do not backfill a synthetic published version. Re-optimize against a valid road-network result before operational use; retain the original record for audit. A local PostGIS/Redis P0 lane verifies rejection of estimated and unavailable-optimizer results without route/job writes, plus single-job concurrent route creation with exactly one successful claim and published version. It does not prove the hosted road-network provider, all concurrent write paths, or production behavior.

## Sensitive access-code operations

- Generate the encryption key in an approved secret manager; never place it in source, logs, evidence, or support messages.
- Before hosted pilot data is accepted, run `npm run jobs:encrypt-access-codes --workspace=backend` once against staging and verify normal job APIs expose only `accessCodeConfigured` while the assigned driver's authenticated manifest can reveal the code.
- Production backfill additionally requires `ALLOW_PRODUCTION_ACCESS_CODE_BACKFILL=true` and explicit launch-owner approval.
- Rotation requires decrypting and re-encrypting every envelope before retiring the old key; changing the environment key alone will make existing codes unreadable.

## Exercises

Record date, operator, release SHA, result, evidence link, and follow-up for each:

| Exercise | Required result |
| --- | --- |
| Postgres restore | Backup restores into an isolated database; readiness and tenant tests pass |
| R2 recovery | A representative proof object is recovered from an independent retained copy and byte-verified in [protected staging](../runbooks/staging-proof-recovery.md); an in-process round-trip is not evidence |
| Rollback | Prior Cloudflare and Render versions restore every health and smoke check |
| Alert | Render/health/Postmark alert reaches the launch owner and is acknowledged |
| Incident | Owner follows triage, customer communication, rollback, and closure runbooks |
| Route day | Trovan operators complete the [protected staging route-day rehearsal](#protected-staging-route-day-rehearsal) on this exact release |

### Protected staging route-day rehearsal

Trovan runs this; a buyer is never required to plan or dispatch a demo. Use only approved synthetic records and identities in the isolated staging environment. Confirm the running customer, API and optimizer release identity before and after the exercise. Do not start until the launch operator has reviewed the allowed synthetic outbound destinations and cleanup. Use a dispatcher and assigned driver in one staging company and an independently authenticated owner in another. Keep the production feature flags and credentials out of this exercise.

Use the [internal two-stop CSV fixture](../../e2e/fixtures/first-fleet-jobs.csv) with the reviewed regional road graph. Copy it to an approved local test folder, replace the example windows with the actual staging test day and explicit local UTC offsets, then upload it using **Jobs → Import CSV**. Reconcile the preview count and coordinate flag before submitting. Use a configured synthetic depot and compatible driver, vehicle and shift. The CSV retains supplied delivery coordinates without requesting a geocode for those stops. It does not prove address-only geocoding; verify that separately within the approved staging quota. Do not share the fixture as a prospect setup task or import real fleet data before the release gates.

Import submits rows in order and shows success only after a fresh Jobs list contains every acknowledged job ID. If a save result or readback is uncertain, choose **Review Jobs**. Compare the original manifest against the unfiltered queue in a fresh dispatcher session. Do not reuse the original file, infer that a missing response means nothing saved, or retry based on a stale queue. Upload only the rows confirmed missing after review; escalate if records cannot be distinguished or Jobs remains unavailable. The dialog prevents immediate replay of the unresolved file; it does not provide cross-session deduplication or atomic batch writes.

Record these required checkpoints in `exercises.routeDay.checks`. Each links to private evidence for the named operator, release SHA, action, expected/observed result and time. Correlate opaque synthetic references across records; do not attach raw proof, addresses, coordinates, customer records, bearer tokens, or public tracking links.

1. **`planPublishDispatch`:** Import and reconcile a small synthetic manifest for the staged regional graph. Plan and publish with verified road-network provenance; dispatch once and inspect the actual driver assignment. Separately verify that unresolved coordinates or estimated travel are draft-only and that gated publish/dispatch leaves no operational state or outbound delivery.
2. **`driverExecutionAndProof`:** Use the assigned driver's own session to arrive, attach a synthetic proof file, service and depart. Verify that the app returns the same proof bytes through its authorized download and that the evidence survives a fresh login. Record a digest, not the file. Replay a late offline GPS event and a timestamp over five minutes in the future: the late event does not replace the current position and the future event is rejected.
3. **`terminalOutcomesAndFollowUp`:** Verify route completion is blocked by an unresolved stop or missing required proof. Record terminal outcomes for serviced and non-serviced stops, then complete the route. In a new dispatcher session verify genuinely serviced jobs are delivered and the failed, skipped or rescheduled jobs remain open for follow-up.
4. **`trackingAndSuspension`:** Verify stopped location sharing retains only the status summary until link expiry. Suspend the synthetic company and verify customer sign-in, existing sessions, queued notifications and old public links stop. After authorized reactivation verify no automatic resend or old-link revival; use newly created links for the positive check. Never perform this against a real customer to establish the gate.
5. **`tenantIsolationAndFreshReadback`:** Read back the exact records and proof in a fresh authorized session; verify the separate company cannot access or change them. Check API-key issue/revoke and socket authorization. Record cleanup with the authorized staging operator.
6. **`outboundWebhookDelivery`:** On the same running staging SHA, use the approved receiver to observe a signed delivery from the synthetic route day. Correlate the expected event with the receiver's actual record, verify signed delivery/replay bounds, and verify denied actions produced no downstream event. Record cleanup with the authorized staging operator. Retain only sanitized receipt identifiers and results, not secrets, signatures, payloads, or private receiver URLs. A configured receiver, subscription, green readiness check or rejected request is not delivery evidence.

The strict provider smoke is supporting evidence. A solver response, an upload done with storage credentials, or a browser preview is not proof that an authorized dispatcher and driver completed the app workflow.

## Alert triage and acknowledgement

1. Record the alert time, environment, current release SHA, and the exact check that failed. Keep credentials, customer records, route data, and full request or response bodies out of the incident note.
2. Check backend `/api/health/readiness` for the affected dependency name and use `/api/health/runtime` only to distinguish a dependency failure from a deployment or worker problem. A `503` blocks promotion and new paid onboarding until readiness returns to `200` and the relevant smoke passes.
3. Check the matching provider or service status and recent deploy history. Do not restart services or rotate provider credentials solely from a probe failure; first confirm the affected component and preserve logs needed to explain the event.
4. The launch owner acknowledges the alert with its event ID, records the first action and customer impact if known, and owns any customer communication. If that owner is unavailable, backup operator coverage has not yet been assigned; treat this as an operational gate before accepting paid pilots.
5. After recovery, repeat readiness and the failing smoke against the running release SHA. Record recovery time, evidence link, follow-up owner, and whether rollback was needed. Close the incident only after the alert receiver confirms acknowledgement and the smoke is green.

The automated staging smoke checks the disposable receiver and its acknowledgement endpoint, returning the exact event ID and `acknowledged: true`. Its `trovan-launch-smoke` actor is automation, not the launch owner. For the operations gate, trigger a separate disposable alert in staging on the same release SHA. Record the alert actually delivered to the launch owner's configured channel and have the named owner acknowledge that same event manually. Retain the event ID, delivery and acknowledgement times, and private evidence links; do not include the alert payload or credentials.

## Promotion record

Do not mark a gate complete without retained evidence.

Production promotion also requires `LAUNCH_GATE_EVIDENCE_JSON` in the protected GitHub production environment. It must name the exact release SHA, contain non-local HTTPS evidence links, be no more than 30 days old, and explicitly record successful Postgres restore, R2 recovery, rollback, alert acknowledgement, incident, Stripe billing, Postmark delivery/bounce, **full staff customer-workspace support**, and **live company-wide contracted-revenue Overview** exercises plus repository-security, privacy/retention, subprocessor, pilot-agreement, and launch-owner approvals. The support evidence must show a real WorkOS operator, target-bound session, permitted edit and audit readback, revocation, and tenant/customer denial—not merely the staging support-read UI. The revenue evidence must show approved signed-order source, live company-wide MRR/ARR readback, and finance reconciliation; do not use synthetic local figures or treat collected cash as MRR. `npm run release:verify-launch-evidence -- <file> <sha>` validates the record shape without printing credentials; it does not independently verify the linked proof.

Start from `docs/launch/launch-gate-evidence.example.json`. Every exercise requires its own `releaseSha` matching the candidate, `environment: "staging"`, `passed: true`, and a named operator. For rollback, this SHA is the candidate being rehearsed; the linked proof also identifies the restored target. Every approval requires `approved: true` and a named approver. The repository-security approval must separately name the reviewed candidate SHA. Exercise and approval timestamps must precede or equal manifest generation. A pass is not an approval, and an approval is not a passed exercise.

For `exercises.alertAcknowledgement`, enter both `delivery` and `ownerAcknowledgement` for the same event. Set `delivered` and `acknowledged` only after reviewing the evidence, put `method: "manual"` on the acknowledgement, and use the same owner name as `approvals.launchOwner.approver`. The timestamps must show delivery, acknowledgement, then exercise completion. An automated acknowledgement or a different coincident alert does not satisfy the gate. A reviewer must still inspect the linked evidence; the validator does not authenticate the person or fetch the links.

The example leaves every result unpassed and unapproved. Use private HTTPS evidence links without embedded credentials; do not put customer data, access tokens, or private evidence contents in the manifest. The validator confirms release identity and record completeness, not that the linked evidence is genuine.

The route-day, staff-workspace and company-revenue records must each explicitly pass, name the same release SHA, identify `staging` as the environment, and predate or equal the manifest timestamp. Each required checkpoint must independently pass and link to private HTTPS evidence without credentials in the URL. A passing exercise summary alone does not satisfy its checkpoints.

- **`staffWorkspaceSupport.checks`:** `workosTargetBoundEntry` proves an authorized staff identity entered the approved synthetic organization with the recorded support reason; `auditedScopedReadAndTenantDenial` proves a bounded read, committed audit and denial for unrelated tenants or customer identity; `auditedEditAndFreshReadback` proves a permitted correction and its committed audit from a fresh session; `expiryExitAndRevocation` proves the capability stops working after expiry, exit and revocation.
- **`companyRevenueOverview.checks`:** `verifiedSignedOrderSource` shows the approved recurring order source; `liveContractedMrrArr` shows the live company-wide contracted recurring totals; `financeReconciliation` reconciles those totals against order evidence and keeps collected cash separate. A Stripe sandbox charge alone does not prove this Overview.

The example leaves all checkpoint flags false. The validator checks the private attestation's completeness; it does not fetch links or certify the observations. These requirements do not authorize support writes, identity changes or production activation.

Keep the source manifest and supporting records in approved private storage. The production workflow validates the manifest from standard input, without writing it to the runner's artifact directory. The downloadable release artifact contains only a validation pass receipt for the exact SHA plus an explicit list of release inventory files. It does not publish approver identities, timestamps, evidence links, or source records. A receipt proves the structural gate ran; it does not replace independent review of the underlying evidence.

- Release SHA:
- Previous Cloudflare version:
- Previous Render backend version:
- Previous Render routing version:
- Local gate:
- Hosted staging gate:
- Restore/R2 gate:
- Rollback/alert gate:
- Security review:
- Privacy/legal approval:
- Launch owner approval:
