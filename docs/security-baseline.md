# Security Baseline

## Auth model
- NestJS is the canonical application edge.
- Auth uses Trovan JWT bearer tokens for authenticated API access.
- WorkOS AuthKit is the preferred managed identity provider in staging and production.
- Local admin password login is a development-only fallback and should be disabled outside local/dev unless there is an explicit break-glass requirement.
- Stripe webhooks remain public only for signed webhook verification.

## Roles
- `OWNER`: full administrative control.
- `ADMIN`: operational administration and dispatch control.
- `DISPATCHER`: route planning, assignment, publish, and dispatch mutations.
- `DRIVER`: execution-only lifecycle actions such as starting or completing assigned routes.
- `VIEWER`: read-only operational visibility.

## Secrets handling
- Production secrets must come from environment variables only.
- `JWT_SECRET` must be set outside local development.
- WorkOS secrets must never be exposed to the frontend:
  - `WORKOS_API_KEY`
  - `WORKOS_CLIENT_ID`
  - `WORKOS_REDIRECT_URI`
  - `WORKOS_LOGOUT_REDIRECT_URI`
- Database TLS behavior must be configured explicitly; self-signed certificates require `DB_SSL_ALLOW_SELF_SIGNED=true`.
- Stripe webhook verification requires configured Stripe secrets and raw request body support.
- Site access codes are encrypted with AES-256-GCM before persistence. Normal job endpoints return only a configured marker; only the assigned driver's authenticated manifest may reveal the plaintext.
- Access-code key rotation requires a re-encryption migration before the prior key is removed.

## Logging and audit
- Every request should carry an `X-Request-ID`; the backend generates one when absent.
- Request logs must be structured and redact sensitive fields such as passwords, tokens, emails, phone numbers, and auth headers.
- Session and platform administration must be auditable:
  - session revocation
  - API key creation and revocation
  - webhook endpoint creation, pause/resume, secret rotation, and replay actions
- Dispatch mutations should emit audit-friendly dispatch events with aggregate type, aggregate id, actor id, event type, and payload.
- Global backend exceptions and authenticated client errors are sent to a bounded monitoring webhook after email, phone, token, and secret redaction.

## Environment expectations
- `CORS_ORIGINS` must be explicitly configured in staging and production.
- `METRICS_TOKEN` is required for staging and production startup, including when `/api/metrics` is protected upstream.
- `SWAGGER_ENABLED=false` is expected in production unless docs are explicitly published behind access controls.
- `TYPEORM_SYNCHRONIZE=true` is allowed only in local/dev/test environments.
- The legacy Express backend is disabled unless `LEGACY_SERVER_ENABLED=true`.
- Routing service and backend should run with separate dev, staging, and prod configuration sets.
- `AUTH_PROVIDER=workos` is expected in staging and production.
- `ALLOW_LOCAL_AUTH=false` is expected in staging and production.
- HTTP JWTs are bound to non-revoked application sessions unconditionally. The old `AUTH_SESSION_ENFORCEMENT` variable has no runtime effect.
- Staging and production readiness should degrade or fail when WorkOS or storage are missing.

## Known gaps
- Staff lead-status PATCH now commits a minimal old/new-status audit with operator user, staff session and request correlation in the same PostgreSQL transaction. A failed audit insert rolls back the status; fresh-connection and customer-denial tests pass locally. Hosted WorkOS/revocation timing and an independent post-fix security review remain open.
- The public lead intake now checks exact normalized request fields rather than unverified email alone and serializes same-email dedup checks in PostgreSQL. Local fail-first, fresh-connection, concurrent-repeat and full disposable P0 tests passed; hosted persistence/Postmark delivery and independent post-fix security verification remain open.
- The sealed 2026-11-13 offline Standard scan (`48f2b5c6-2b6a-454c-a036-ada4df1c103f`) found six medium and four low issues in selected security-sensitive paths. Its 1,128-file inventory was not exhaustively reviewed, and no hosted provider behavior was tested. After that snapshot, local guards were added for unstarted/terminal stop outcomes, finalized-route proof and note writes, per-route scheduler failure isolation, exact-request lead deduplication, and transactional staff lead-status auditing. Automatic timed notices now recheck old-route eligibility under the tracking-link issuance lock and fence the provider reservation to the service-access version captured at issuance; a quick suspend/reactivate cannot resend an old queued notice. The latest disposable PostgreSQL/Redis/routing gate passed 36 migrations, six real-stack checks, and 1,283 backend tests across 147 files. The release workflow now byte-attests customer and staff HTML entrypoints as well as built JavaScript/CSS; the HTML change has local fail-first coverage, but no hosted exact-SHA proof. These are local remediations, not a post-fix independent scan or production clearance. Tenant SSO/MFA settings, staff WorkOS revocation delivery, customer location cutoff timing, hosted lead/Postmark behavior, and deployed HTML attestation remain to resolve or prove; the new lead mitigations also require independent post-fix review.
- API-key route tracking and the location-bearing driver/vehicle lists now recheck active service under a shared organization lock through their database reads. Suspension takes that organization's write lock, so an admitted read that starts after suspension wins is denied. Local fresh-connection PostgreSQL concurrency tests pass; authenticated hosted API-key timing and an independent post-fix security review remain open.
- The local service-access write now rechecks the exact allowlisted WorkOS operator and login under the customer organization lock before suspend/reactivate. The audit identifies the originating staff session. A deterministic fresh-connection PostgreSQL race test covers revocation while the write is pending; hosted WorkOS timing and an independent post-fix security review remain open.
- Audit coverage exists for route lifecycle and assignment, but broader cross-module audit coverage is still incomplete.
- Rate limiting is globally enabled, but endpoint-specific policy tuning still needs production calibration.
- The vulnerable React Router dependency has been removed. Trovan's project-owned router is limited to a fixed route table and application-controlled navigation; reassess it before adding more dynamic routing features.
- Production dependencies must have zero critical/high advisories at every release. The lockfile and scoped overrides are part of the release candidate.
- Backup/restore automation exists as scripts and runbooks, but restore drills still need scheduled execution evidence.
- Provider provisioning still depends on real environment credentials for WorkOS, Stripe, Postmark, and R2. SMS/Twilio is disabled for the pilot.
- Provider provisioning also depends on Mapbox, a contracted OSRM-compatible matrix endpoint, and a named error-monitoring receiver.
