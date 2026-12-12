# Trovan staff support entrypoint contract and inventory

Status: source inventory and change gate, **not** approval to enable full customer-workspace entry or production support writes. Source snapshot: isolated release candidate with the 2026-11-18 finance-only signed-terms read. Reproduce the exact decorated entrypoint list, HTTP paths, source lines and digest with `npm run release:verify-staff-support-surfaces -- --inventory`; run the gate with `npm run release:verify-staff-support-surfaces`. The gate is included in `npm run test:release-scripts`.

Owner policy is [TROVAN_OWNER_POLICY_2026-09-29.md](TROVAN_OWNER_POLICY_2026-09-29.md). Trovan may enter without customer preapproval, but each action still requires a reasoned, 15-minute, original WorkOS staff-session-bound capability, target and expiry shown in the UI, a confirmation for edits, and a durable audit. Staff may make only approved operational corrections. Customer sign-in is blocked during suspension. Full support workspace is a paid-pilot prerequisite, but `workspaceAccessEnabled` remains `false` and production UI/write flags remain blocked until independent security review and hosted proof. The backend separately defaults `TROVAN_SUPPORT_READS_ENABLED=false`; it denies new support sessions and all capability-backed customer-data reads and writes even if a caller bypasses the hidden frontend. Existing session metadata and explicit session revocation remain available to the original staff login while that flag is off. A staging support exercise must deliberately enable the backend read flag only after the scoped architecture review; production remains off pending all gates.

## What the source scan covers

The TypeScript decorator scan inventories 256 current entries across all `backend/src`: 105 HTTP write-method routes, 108 HTTP GET/HEAD/OPTIONS/SSE routes, 15 GraphQL mutations, 14 GraphQL queries/subscriptions, 6 Socket.IO messages, 7 scheduled/queue/event methods, and 1 file-upload ingress. The frozen SHA-256 of sorted entry IDs is `6faa38d3937231b76e0daf0d6347324b007bdd3197a11a80d726ffbc78e35840`. A change in decorated entrypoints fails the release-script test until reviewed. A new staff support write also fails an exact seven-route allowlist check. The controller guard, no-store responses, backend write kill switches, and production staff UI restrictions have separate contract checks.

The November 18 inventory diff contains one GET, `GET /api/staff/revenue/organizations/:organizationId/pilot-terms/latest`. It requires an approved staff finance login and the existing default-off revenue flag, returns a target-specific no-store snapshot, and records a read audit. It is outside the support capability and does not add a write endpoint or alter the support allowlist.

This is **not** an exhaustive semantic data-flow audit. A GET or GraphQL query can have side effects; services can write indirectly; runtime-registered handlers and external providers are not proven by decorators. The scan does not prove authorization, tenant isolation, atomic audit, webhook effects, or safe customer data projection. Those require per-action source review and fresh-session, real-PostgreSQL, WorkOS, R2, webhook and hosted tests before enabling support workspace access.

## Decorated mutation ingress, by owning file

Every method below is denied to a staff support capability unless it is one of the five specifically approved customer-data corrections in `StaffSupportSessionsController`. Normal customer-role authorization does **not** become staff impersonation. The command above gives the exact HTTP verb/path for each method.

| Boundary and file | Count | Decorated methods |
| --- | ---: | --- |
| Client error intake `error-monitoring.controller.ts` | 1 | `captureClientError` |
| Auth `auth.controller.ts` | 6 | `login`, `logoutUrl`, `revokeSession`, `staffLogoutUrl`, `staffWorkosCallback`, `workosCallback` |
| WorkOS webhook `workos-webhook.controller.ts` | 1 | `receive` |
| Customer records `customers.controller.ts` | 3 | `create`, `remove`, `update` |
| Depots `depots.controller.ts` | 1 | `create` |
| Dispatch `dispatch.controller.ts` | 20 | `applyReroute`, `approveReroute`, `approveRouteVersion`, `assignDriver`, `cancelRoute`, `completeRoute`, `create`, `createGlobal`, `manualDispatch`, `moveStop`, `partialUpdate`, `previewReroute`, `publishRouteVersion`, `rejectReroute`, `reorderStops`, `requestReroute`, `reviewRouteVersion`, `snapshotRouteVersion`, `startRoute`, `update` |
| Route runs `route-runs.controller.ts` | 18 | `complete`, `createException`, `createMessage`, `dispatch`, `failed`, `markArrived`, `markMessagesRead`, `note`, `proof`, `proofDecision`, `proofFile`, `reassign`, `reschedule`, `revokeShareLinks`, `serviced`, `shareLink`, `start`, `updateException` |
| Drivers `drivers.controller.ts` | 4 | `create`, `patch`, `remove`, `update` |
| Jobs `jobs.controller.ts` | 5 | `create`, `importJobs`, `patch`, `remove`, `update` |
| Public leads/operator leads `marketing-leads.controller.ts` | 3 | `create`, `postmarkBounce`, `update` |
| Onboarding `onboarding.controller.ts` | 2 | `setChampion`, `updateProgress` |
| Customer organizations `organizations.controller.ts` | 4 | `create`, `inviteToCurrentOrganization`, `revokeCurrentInvitation`, `updateCurrentSettings` |
| Planning `planning.controller.ts` | 8 | `acceptPublishRisk`, `batchMoveStops`, `generateDraft`, `insertJob`, `publish`, `reoptimize`, `updateGroup`, `updateStop` |
| API keys and webhooks `platform.controller.ts` | 6 | `createApiKey`, `createWebhook`, `replayDelivery`, `revokeApiKey`, `rotateWebhookSecret`, `updateWebhook` |
| Shifts `shifts.controller.ts` | 4 | `cancelShift`, `create`, `endShift`, `startShift` |
| Service access `staff-operations.controller.ts` | 1 | `changeServiceAccess` |
| Proof reconciliation `staff-proof-reconciliation.controller.ts` | 1 | `settle` |
| Pilot terms/evaluations `staff-revenue.controller.ts` | 2 | `recordEvaluation`, `recordEvent` |
| Narrow support `staff-support-sessions.controller.ts` | 7 | `acknowledgeException`, `assignInitialRouteDriver`, `correctCustomerContact`, `end`, `renameCustomer`, `renameJobCustomer`, `start` |
| Stripe billing `subscriptions.controller.ts` | 3 | `cancelSubscription`, `createSubscription`, `handleWebhook` |
| Tracking `tracking.controller.ts` | 1 | `ingest` |
| Vehicles `vehicles.controller.ts` | 4 | `create`, `patch`, `remove`, `update` |

GraphQL mutation entrypoints are `customers.resolver.ts` (`createCustomer`, `deleteCustomer`, `updateCustomer`), `drivers.resolver.ts` (`createDriver`, `deleteDriver`, `updateDriver`), `jobs.resolver.ts` (`cloneJob`, `createJob`, `deleteJob`, `updateJob`, `updateJobBilling`, `updateJobLifecycle`), and `vehicles.resolver.ts` (`createVehicle`, `deleteVehicle`, `updateVehicle`). The support capability must not be accepted by GraphQL context or resolvers.

Socket.IO entrypoints are `dispatch.gateway.ts` (`handleSubscribeRoutes`, `handleSubscribeVehicles`) and `tracking.gateway.ts` (`handleDriverLocation`, `handleGetStatistics`, `handleGetVehicleHistory`, `handleSubscribeLocations`). `driver:location` is a mutable telemetry ingress; the rest are still tenant-sensitive reads/subscriptions. No support capability may authenticate to these namespaces as a customer or driver.

The two `audit.controller.ts` GET routes (`list`, `overview`) are included in the 107 HTTP read-method entries. They are tenant-sensitive despite GET being a read method; a support capability must not invoke them with a customer identity. The new `staff/support-sessions/:sessionId/organizations/:organizationId/activity` GET is a separate bounded support-session summary. It requires the original staff login, exact target, live capability and active customer service; filters the durable audit by actor, target, session ID, source and reviewed action names; and returns only action, actor, entity identifier and timestamp. It does not return audit before/after values. Viewing the activity writes its own durable audit row, omitted from the paginated summary to keep pagination stable.

The support Overview combines the existing audited `/routes`, `/jobs`, and `/exceptions` first pages after a deliberate staff action. It displays no partial figures when any read fails, labels counts as capped recent records rather than tenant-wide totals, and clears them on exit or expiry. The separate staging staff build may expose this bounded read UI for hosted exercise; the production build rejects it and both deployable builds reject support-write UI. No hosted support exercise has passed yet. This adds no customer-role API access, new backend entrypoint, or production enablement. It is a diagnostic snapshot, **not** full customer-workspace entry.

**2026-11-16 route-status addendum:** The existing audited route-detail read now includes at most 200 stop-status records for independently owned, visible route jobs. Each stop is additionally bound to the exact target organization and route; the projection is sequence, job ID, known status, planned/actual arrival and departure, and whether proof is required. It excludes driver GPS, stop notes, access instructions and proof contents. A status outside the reviewed lifecycle fails the whole read for operator review; the response and audit explicitly mark truncation. The staff client rejects malformed, foreign-job or extra-field stop projections and discards its in-memory capability. This is a local operational diagnosis improvement, **not** general customer-portal impersonation or full support-workspace approval.

Background/event entrypoints are `dispatch.worker.ts` (`handleAutoDispatch`), `route-runs.service.ts` (`processTimedCustomerNotifications`), `jobs.processor.ts` (`handleJobProcessing`, `handleRouteAssignment`), `platform.service.ts` (`drainWebhookOutboxTick`), `shift-completion.cron.ts` (`handleShiftCompletion`), and `tracking.gateway.ts` (`broadcastVehicleLocations`). They may propagate effects from user writes and need separate tenant/suspension/audit checks; a staff support action must not bypass those controls. The file-upload ingress is `route-runs.controller.ts` (`proofFile`), with `ProofStorageService` writing the reserved R2/local object. Raw proof and file upload/download are outside support scope.

## Narrow support actions and effects

| Action | Target and permitted effect | Downstream effect to verify |
| --- | --- | --- |
| `correctCustomerContact` | One target-tenant customer email/phone, with expected previous values | Audit stores masked contact before/after; no bulk customer update. |
| `renameCustomer` | One target-tenant customer name, with expected prior name | Exact name before/after and capability/session ID in the same transaction as the update. |
| `renameJobCustomer` | Only pending/unscheduled, unassigned, nonarchived target-tenant job label with expected revision | Job update and durable audit in one transaction; no completed/assigned job correction. |
| `assignInitialRouteDriver` | Initial driver assignment only, via existing dispatch validation and expected route timestamp | Dispatch assignment notification after commit; verify no route start/publish or guard bypass. |
| `acknowledgeException` | Open target-tenant route exception, expected revision | Stages bounded webhook event and durable audit in the same transaction; raw exception detail is excluded. |

`start` and `end` create/revoke the support capability; they are not general customer-data edits. All five corrections are individually gated by `TROVAN_SUPPORT_WRITES_ENABLED`, default `false`, and require the original staff login, target, unexpired capability, and active service state. The current controller has an operator guard and no-store responses. Broad workspace access is still explicitly disabled.

## Outside the support capability

No staff support edit may use normal customer REST/GraphQL routes; billing, refunds, credits, taxes, service toggles, users/roles/SSO, API keys, webhooks, export/deletion, historical telemetry, raw proof, completed jobs, route publishing or dispatch-guard bypass remain excluded. Trovan operator service-access and finance controls have separate roles and approval/audit paths; they are **not** support-session permissions. The public lead and bounce surfaces are company-only or public intake, never customer tenant data.

## Remaining enablement gates

Local scoped-access checkpoint (2026-11-18): the existing no-store session metadata GET supports an explicit `availabilityFor` target. That branch requires the exact originating WorkOS staff login, support capability, target, read enablement, expiry and unchanged active service state through the existing scoped authorization check. It returns only the session ID and expiry; the base GET retains its existing metadata contract. No new route, customer payload, data-read entitlement, write permission or inventory hash change. The browser checks availability every 20 seconds while visible and on return to a visible tab; denial or an unconfirmed check discards the capability and clears protected pages and dialogs. Local expiry and page exit clear the view without waiting for the network; server revocation on page exit is best effort. In-flight responses after closure are not applied. Customer and staff share the presentation-only route-stop status component, with distinct data sources and no customer action, socket, or proof handler imported into staff.

1. Review each allowed correction against its real downstream consumers: search/list projections, dispatch notifications, webhooks, queue jobs, stale UI state, and tenant-scoped audit readback. Resolve any mismatch without broadening the allowlist.
2. Add negative and positive real-PostgreSQL HTTP tests for every correction: other organization, wrong WorkOS staff identity/session, stale expected value, expired/revoked capability, suspended customer, audit-insert failure rollback, and fresh-session readback. Keep preview-only UI tests separate.
3. Independently security-review the customer-UI entry architecture. No shared customer JWT, generic owner membership, customer role impersonation, or universal API proxy. Retain target/expiry banner and confirmation for edits.
4. Prove exact-SHA staging behavior with real WorkOS login/revocation, PostgreSQL transactions, R2, outbound webhook receiver, queue/worker, and audit readback. Only then consider changing `workspaceAccessEnabled` and production flags.
5. Keep finance separate: “net collected recurring · last 30 days” uses verified Stripe payments less full refunds and excludes tax. The path is default-disabled and remains unavailable until live invoice-line/refund reconciliation and finance approval. It is not contracted MRR/ARR.

### 2026-11-13 local HTTP verification checkpoint

The customer-name and unstarted-job-label corrections now have separate signed staff HTTP tests for a different staff login, a customer login, missing/invalid capability, wrong target and foreign record, disabled writes, stale state, expiry, no-store response projection, and fresh-connection PostgreSQL record/audit readback. The disposable P0 stack applied 36 migrations and passed 1,293 backend tests across 148 files after one corrected test-fixture failure. Service-level audit-insert rollback tests remain separate; this checkpoint does not claim an exhaustive downstream-effects review, hosted WorkOS proof, full workspace entry, or permission to enable production support writes.

### 2026-11-13 scoped-write HTTP failure matrix

The contact correction, exception acknowledgement, and initial route-driver assignment now also reject a second login of the same approved staff actor, customer JWT, missing capability, wrong target, disabled writes and stale state over the signed HTTP boundary. A shared fresh-PostgreSQL fixture proves all three reject suspended customer service and an expired capability without changing customer records. A database trigger that rejects each corresponding durable audit action makes each HTTP mutation fail and leaves the customer contact, exception state, route, driver and vehicle unchanged on a fresh connection. The final disposable P0 lane applied 36 migrations, passed six real-stack checks and **1,295 backend tests across 148 files**. This is local test evidence only; it does not complete the downstream-effect review, independent customer-UI entry review, hosted provider proof or full support workspace.
