# Assisted-Pilot Hosted Staging

Target topology: Cloudflare serves the frontend; Render hosts Postgres, Redis, the Nest backend, and the routing service. Automatic provider deploys **must be disabled and checked in each provider**. `.github/workflows/release.yml` deploys an explicit 40-character commit SHA.

Start with the [first-fleet staging decision sheet](runbooks/first-fleet-staging-decision.md) to separate reviewed source from live inventory, record the cost ceiling, and choose the **next single approval**. A green PR is not a staging release.

## Provisioning

Before enabling any database ingress, follow the [database network review and offline check](runbooks/staging-db-network.md). Match the independently approved target and exact service outbound ranges to provider readback. A matching plan does not authorize provisioning or establish connectivity.

1. Confirm the staging-only budget and exact account charges with the owner first. Do **not** import the production-oriented `render.yaml` into the staging workspace; it creates web services and attaches a migration hook.
2. Use a separate workspace and region-local private network with new empty Postgres, persistent Redis-compatible Key Value with no eviction, and private API, optimizer, and OSRM services. Keep external Postgres access closed until you can restrict its certificate-verified hostname to the required staging source networks. Do not share production credentials, storage, or data.
3. Create the API as a [Git-backed Render private service](https://render.com/docs/private-services) with Docker context `.`, Dockerfile `backend/Dockerfile.render`, and nonsecret `TROVAN_IMAGE_MODE=staging`. [Render passes Docker environment settings as build arguments](https://render.com/docs/docker#environment-variable-translation). Keep auto-deploy off and pre-deploy and first-deploy commands empty. Keep the image's start command and use **bootstrap** below; even the initial deploy must not start the API or run migrations.
4. Configure protected GitHub staging and production environments with different credentials. Configure named testers and machine Access before publishing any staging route. Prove anonymous requests to customer, staff, API and optimizer origins are denied, with no direct bypass. Provider callbacks require a constrained hostname/path and application signature checks, not a blanket Access bypass.
5. Run the [read-only exact-SHA migration plan](runbooks/migration-recovery.md#exact-sha-staging-migration-gate) against the confirmed empty staging target. After separate migration approval, set up the guarded pre-deploy command and switch to **serve** for that exact deploy, with Access already configured. In the protected GitHub staging environment set `TROVAN_STAGING_INITIAL_ACTIVATION_SHA` to the separately approved, CI-verified commit. Run **Promote Trovan Release** with `target=staging`, `staging_mode=activate`, and that full SHA. The deploy requires rollback targets, the same guarded pre-deploy in `fresh` schema mode, protected runtime, and exact app/asset bytes. It does not require placeholder application sessions and cannot record verified staging.
6. Once that commit is serving, clear the initial activation pin. Provision the approved synthetic tenants, dispatcher, driver and staff roles through the reviewed staging fixture procedure before collecting their real staging sessions. Keep credentials in the protected environment; do not use the table-clearing local seeder, create a local auth bypass, import real fleet data, or reuse production identities. Run **Promote Trovan Release** with `target=staging`, `staging_mode=verify-running` and the **same SHA**. It checks the running releases and rebuilt assets, then runs strict provider, customer WorkOS and staff WorkOS tests. It does not invoke Render/Cloudflare deploys or the migration hook. A verification failure can be retried with fresh sessions against the already running SHA.
7. Normal staging releases with already provisioned test identities can use the default `deploy-and-verify` mode. Promote that same SHA to production only after all staging, operations, legal and security gates are green and production promotion is approved separately. Production accepts only the default mode.

Pin the separate Render workspace ID as `RENDER_STAGING_WORKSPACE_ID` in the protected GitHub staging environment. Before either service deploys, CI checks the live management configuration for both private service IDs and the API's exact approved migration hook and SHA. This read-only check does not approve a migration or validate the database itself. If activation fails after the migration might have run, inspect the ledger using the read-only plan before retrying; never rerun fresh mode against an already migrated database. The retained bootstrap versions are recovery targets, not proof of a previous verified app release.

### API bootstrap and serving phases

- **Bootstrap (default):** set `TROVAN_STAGE_PHASE=bootstrap` or leave it unset. Configure the certificate-verified external `DATABASE_URL`, independently copied password-free `TROVAN_STAGING_DB_EXPECTED_TARGET`, and `TROVAN_STAGING_DB_EXPECTED_ROLE`. Add `DB_SSL_CA_PATH` only if the verified chain requires it. Follow the [database preflight contract](runbooks/migration-recovery.md#preflight-commands). A valid first boot logs a narrow TLS/read-only receipt and opens only the private health listener. Readiness is 503; authentication, workers and the connector do not start. Check the receipt and schema before asking to migrate. Do not attach a tunnel route or supply a real tunnel token in bootstrap.
- **Serve (explicit):** after the approved migration, set `TROVAN_STAGE_PHASE=serve` and supply a stage-only `TUNNEL_TOKEN` in the provider secret store. The same DB/TLS target guards apply, but the schema need not be empty. Set an explicit private port (for example `10000`), matching the connector's API route. The image supervises the API/worker and connector; if either exits the service stops rather than serving only part of the stack. No startup phase runs migrations. Local health does not prove connected-tunnel or Access behavior.

### Provider callback ingress

Use a dedicated HTTPS hostname on the approved staging domain. Pin its exact origin with no path, trailing slash, credentials or port as `TROVAN_STAGING_CALLBACK_ORIGIN` in the Render staging backend and protected GitHub staging environment. This hostname must not appear in `TROVAN_STAGING_ACCESS_ORIGINS`. Keep Access on the general API, customer, staff and optimizer hosts.

Configure the [Cloudflare Tunnel route](https://developers.cloudflare.com/tunnel/configuration/) for only that callback hostname to reach `http://127.0.0.1:20242` in the API container, with `httpHostHeader` pinned to the callback hostname. Never point it or a wildcard at the general API port. In serving mode the API image also supervises this loopback relay; it is absent in bootstrap.

| Provider | Only allowed callback path | Backend authentication |
| --- | --- | --- |
| WorkOS webhooks | `/api/auth/workos/webhook` | WorkOS signature and event timestamp |
| Stripe sandbox | `/api/subscriptions/webhook` | Stripe signature over the raw body |
| Postmark bounce webhook | `/api/marketing-leads/postmark/bounces` | Staging-only HTTP Basic credentials |

Keep browser OAuth redirects and staff readback on their protected origins. The relay forwards only the listed JSON POST requests and their respective provider credentials. It preserves signature input bytes, limits body size and concurrency, strips cookies and Access headers, and returns bare HTTP 200 after an accepted backend response, matching [Postmark's delivery requirement](https://postmarkapp.com/developer/webhooks/webhooks-overview). Do not include full original email content in Postmark bounce events. The protected GitHub `POSTMARK_BOUNCE_WEBHOOK_URL` must identify the exact HTTPS route without credentials; enter the credentials in the provider's webhook authentication settings.

GitHub rejects host overlap or a mismatched Postmark URL before deploy. After deploy and before provider smoke it checks seven expected denials without credentials. A Cloudflare sign-in page or generic 404 does not pass. Positive provider delivery, storage and staff-only readback remain separate hosted acceptance checks.

## Protected staging service probes

- The customer and staff stage Workers bind only `customer-stage.trytrovan.com` and `staff-stage.trytrovan.com`, respectively. Both staging configurations explicitly disable `workers.dev` and version preview URLs; production Worker settings and DNS are separate. After owner approval, reserve the stage hostnames and configure named-user and machine [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) on both **before** publishing release assets. Set GitHub staging `FRONTEND_URL` and `STAFF_FRONTEND_URL` to those exact HTTPS origins.
- For a new stage, bootstrap the named Workers with inert, data-free responses, both alternate URL types disabled, and the Access policies in place before exposing their custom hostnames. Do not enable an alternate public URL to work around preflight. Before deploying release assets, the workflow makes five unauthenticated read-only checks: both roots, the website intake and intake-health paths, and staff sign-in. DNS/TLS errors or a publicly reachable response fail the gate. After deploy, verify authenticated access, both exact build identities, and the absence of developer, preview, and other alternate routes in the dashboard. A local config and anonymous denial alone do not prove the hosted policy or that every old route is disabled.
- In the protected GitHub staging environment, set `TROVAN_STAGING_ACCESS_ORIGINS` to the comma-separated, credential-free HTTPS origins for the customer site, staff site, backend and optimizer. Each site must have its own origin; use no paths or wildcards. Review these separately against the stage deployment bindings.
- Store the scoped Cloudflare service token as `TROVAN_STAGING_ACCESS_CLIENT_ID` and `TROVAN_STAGING_ACCESS_CLIENT_SECRET` environment secrets. Use a **Service Auth** policy for just those staging applications. Do not use these values as build variables, production variables, or Playwright-wide headers. [Cloudflare service-token setup](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
- The protected release builds the customer and staff apps in `staging` and `staff-staging` modes, respectively. These builds do not load dotenv files and reject unreviewed `VITE_` inputs. Only GitHub's reviewed stage `BACKEND_URL` supplies the API and customer socket, and the exact SHA is required. Leave the old GraphQL value unset; do not add credentials to a client variable. This is a build-input gate, not proof that the configured origin or hosted Access policy is correct.
- Before uploading either frontend, the release also reads `/api/auth/config` on the verified API. It requires configured, enabled WorkOS; disabled local password sign-in; and the exact customer `FRONTEND_URL/auth/callback`. An HTML fallback or an auth-disabled HTTP 200 fails this gate. A configuration pass does not substitute for either hosted login exercise.
- The release workflow preflights this configuration before deploy. Health, sitemap and framing, exact-SHA, deployed asset, and script-based smoke checks send the service headers only to their bound staging origins and do not follow redirects with them. The health gate separately checks that unauthenticated requests to all four origins are denied. Keep app authentication enabled in addition to the edge check.
- The deployed asset verifier also requests each website and login route from the public metadata catalog at its extensionless path. It requires the exact built HTML at that path, not a redirect or the homepage SPA fallback with the same SHA. The release receipt records each route hash. Staff still has its own entrypoint and bundle checks.
- The Node Socket.IO smoke connects only to the exact staging API origin over TLS, using the machine token on the WebSocket upgrade and a separate Trovan session inside Socket.IO. Both dispatch and tracking must confirm the exact subscribed room for a fleet session, and return their explicit application denials for a driver session and an edge-only connection. Edge failures, redirects, unexpected rooms and timeouts fail the check. Protected staging's customer build also uses that API origin for sockets and allows the browser's Access cookie on its cross-origin polling handshake, never the machine headers. The production socket target and cookie mode are unchanged.
- Browser WorkOS tests use separate short-lived browser sessions, described below. The machine token is deliberately not passed to Playwright; do not disable Access or waive the browser gate to get a green run.
- The verified staging artifact retains `staging-smoke-receipt.json`: the exact candidate SHA, workflow attempt and allowlisted passed check names. Missing, duplicate, failed or skipped required checks prevent the receipt and the staging attestation. Keep raw reports, provider responses, identity details and credentials out of the artifact. The receipt does not replace the separately reviewed WorkOS, route-day, recovery or launch-owner evidence.
- The hosted smoke keeps raw command output and detailed results in a restricted temporary runner directory. This step's diagnostics contain only counts and allowlisted check names, or a generic early-failure notice. Use protected staging configuration and provider logs to diagnose an early failure; do not upload the temporary directory or paste its contents into public issues.

## Required backend values

- URLs/security: `FRONTEND_URL`, `CORS_ORIGINS`, `METRICS_TOKEN`, `ROUTING_SERVICE_INTERNAL_TOKEN`
- WorkOS: `WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `WORKOS_REDIRECT_URI`, `WORKOS_LOGOUT_REDIRECT_URI`
- Customer SSO/MFA policy is not controlled by Trovan's customer Settings API. A Trovan operator must configure and verify any requested organization authentication policy in WorkOS, then test both the permitted sign-in path and the denied fallback path before making a customer-specific claim. WorkOS-hosted MFA applies to non-SSO users; for SSO users, verify MFA at the customer's identity provider. Legacy `settings.identity.ssoEnforced` and `mfaEnforced` values are not enforcement evidence. Customer Settings must not write WorkOS organization/connection IDs, domain verification, or these flags. See [WorkOS organization policies](https://workos.com/docs/authkit/organization-policies) and [WorkOS MFA](https://workos.com/docs/authkit/mfa).
- Trovan staff: `TROVAN_OPERATOR_ORGANIZATION_ID` (the internal staff organization's immutable database UUID) and `TROVAN_OPERATOR_WORKOS_USER_IDS` (comma-separated, explicitly approved immutable WorkOS user IDs). Provision staff in that internal organization. Create a separate WorkOS application in the same WorkOS environment for `STAFF_WORKOS_CLIENT_ID` and `STAFF_WORKOS_API_KEY` (distinct from customer credentials), with exact `STAFF_WORKOS_REDIRECT_URI` and `STAFF_WORKOS_LOGOUT_REDIRECT_URI`; staff sign-in fails closed when any of these are absent. The signed `WORKOS_WEBHOOK_SECRET` endpoint must subscribe to `session.revoked` and `user.deleted` events for both applications. Customer membership roles, email domains, org slugs, and customer WorkOS sessions do not grant access. Missing operator values fail hosted startup. Verify customer and staff callback paths, then revoke a disposable staff WorkOS session and prove its existing Trovan token is denied after the signed event reaches the backend.
- Geocoding: after explicit spend approval, set `GEOCODING_PROVIDER=mapbox`, an entitled `GEOCODING_API_KEY`, `GEOCODING_PERMANENT_ENABLED=true`, and the approved positive `GEOCODING_MONTHLY_REQUEST_LIMIT`. Set the flag and cap on the backend and in the matching GitHub environment for smoke preflight; remove any legacy `GEOCODING_BASE_URL` override. Jobs with supplied coordinates do not use paid requests. If Redis is unavailable or the cap is reached, a new address-only job can remain unresolved and must not become routable by assumption. Keep staging Redis and tokens separate from production. This counts Trovan-initiated attempts in the UTC month; it is not a provider invoice cap and depends on preserving the Redis counter. See the [Mapbox storage contract](https://docs.mapbox.com/api/search/geocoding/#storing-geocoding-results).
- Monitoring: `ERROR_MONITORING_WEBHOOK_URL`, `ERROR_MONITORING_WEBHOOK_TOKEN`, `ERROR_MONITORING_TEST_READBACK_URL`, `ERROR_MONITORING_TEST_ACK_URL`. The disposable receiver must support lookup by the `eventId` query parameter and automated acknowledgement by POST; the acknowledgement URL may contain an `{eventId}` placeholder. This smoke verifies receiver transport only. Use a separate synthetic alert for the [named owner's manual acknowledgement](launch/assisted-pilot-operations.md#alert-triage-and-acknowledgement).
- Sensitive fields: `ACCESS_CODE_ENCRYPTION_KEY`, `ACCESS_CODE_KEY_VERSION`
- Stripe test mode: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_LAUNCH`, `STRIPE_PRICE_SCALE`, `STRIPE_ALLOW_TEST_EXERCISE=true`. The gate rejects live keys, verifies the canonical $399/$899 monthly prices, and creates a synthetic sales-assisted `send_invoice` subscription for a customer without an email address. It proves a decline leaves that invoice open, pays the same invoice, verifies period-end cancellation, confirms a refund on the invoice's captured charge, and verifies fixture cleanup. Mocked results do not count as passing this hosted gate.
- Postmark: `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM_EMAIL`, `LEAD_INTAKE_EMAIL`, `LEAD_INTAKE_FROM_EMAIL`, `POSTMARK_WEBHOOK_USERNAME`, `POSTMARK_WEBHOOK_PASSWORD`, `POSTMARK_BOUNCE_HASH_KEY`; the protected GitHub staging environment also needs `POSTMARK_BOUNCE_WEBHOOK_URL`. Configure that URL as Postmark's bounce hook with the same Basic-auth username/password. Strict smoke proves the operator message reaches a `Delivered` event and a synthetic soft bounce is authenticated, persisted with a hashed recipient, and routed to monitoring.
- R2: `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`

## Required routing-service values

- `ROUTING_SERVICE_INTERNAL_TOKEN`
- `ROUTING_MATRIX_PROVIDER=osrm`
- `ROUTING_MATRIX_BASE_URL`, `ROUTING_MATRIX_PROVIDER_LABEL`, `ROUTING_MATRIX_TOKEN`
- `ROUTING_MATRIX_ALLOW_FALLBACK=false`
- `TROVAN_SOLVER_VERSION`

Bind the staging-only database, Redis, routing host, and a new JWT secret explicitly; do not use the production Blueprint's database reference as the verified TLS URL. Keep:

```text
SELF_SERVE_BILLING_ENABLED=false
SMS_NOTIFICATIONS_ENABLED=false
LAUNCH_PROFILE=assisted-pilot
QUEUE_REQUIRED=true
STRICT_ENV_VALIDATION=true
```

Do not set `VITE_AUTH_BYPASS` or `VITE_MOCK_PREVIEW` in any hosted environment.

## Protected release environment

**Customer map:** configure `ESRI_BASEMAP_BROWSER_KEY` separately in each approved GitHub environment. The protected customer build exposes it as `VITE_ESRI_BASEMAP_BROWSER_KEY` in public JavaScript. Use only a basemap-only browser credential restricted to that exact customer origin. Never supply a server credential, use a wildcard, reuse production access in staging, or pass this value to Staff. The build checks input shape, not licensing, allowed origins, usage limits or billing. Verify the allowed origin and rejected foreign origin, attribution, offline fallback, and zero map requests on public tracking before promotion. Provisioning or paid requests require separate approval.

The GitHub environment must contain the provider deployment credentials, the environment's frontend/backend/routing URLs, a dispatcher auth token, an OWNER/ADMIN token for a genuinely different organization (`STAGING_SECOND_ORG_AUTH_TOKEN`), a separate driver auth token, an already-expired staging JWT (`STAGING_EXPIRED_AUTH_TOKEN`), WorkOS hosted/test credentials, Mapbox and contracted matrix credentials, metrics/routing/monitoring/encryption secrets, Stripe test credentials, an outbound-webhook receiver, Postmark credentials, and R2 credentials. `scripts/launch-env-status.mjs` reports missing names without printing values. The two organization tokens must resolve to distinct organization IDs; strict smoke creates a scoped API key, proves the other organization cannot list or revoke it, and confirms the primary key remains usable. The expired JWT must have a valid staging signature and an `exp` claim in the past; it is used only to prove the hosted expiry path rejects stale sessions.

## Verification

Before any provider deployment, the staging release workflow runs `node scripts/staging-smoke-preflight.mjs` with the exact step-scoped inputs passed to its later strict smoke. Missing R2 or Stripe test inputs, missing lead-test opt-ins, unsafe origins, a live Stripe key, or disabled strict checks stop the run. This check prints setting names and fixed reasons only; it does not contact providers, write artifacts, test credentials, or authorize provisioning, writes or migrations. Passing it is not a hosted verification pass.

Before strict smoke can run test writes, pin the three distinct synthetic organization UUIDs in GitHub staging: `STAGING_FIXTURE_PRIMARY_ORG_ID`, `STAGING_FIXTURE_SECOND_ORG_ID`, and `STAGING_FIXTURE_STAFF_ORG_ID`. Copy them from the reviewed staging fixture records, not from the sessions being tested. The preflight rejects missing, malformed and repeated UUIDs. During verification the smoke uses the protected API's current session readback to prove two distinct fleet owners/admins, a separate driver-only user in the primary fleet, and the separately approved Trovan staff session. It expects each to use WorkOS and a distinct application session, requires the existing Staff-only guard to accept the operator, and requires the expired session to receive 401. A mismatch stops before lead, billing, key and storage exercises; the receipt does not print identity or session values. The Staff organization-list read is itself audited by the existing API. This check does not create organizations, memberships or allowlist entries.

Use a separate `STAGING_OPERATOR_AUTH_TOKEN` from a Trovan-internal staff session for lead and Postmark bounce readback. The primary and second customer-organization tokens must receive HTTP 403 on the global lead queue. Never reuse a customer token as an operator token.

The strict lead check submits only to `STAGING_FRONTEND_URL` (the protected website Worker). Leave `STAGING_WEBSITE_LEAD_EXERCISE` unset until the owner approves the protected staging targets, isolated D1 and Postmark server, a dedicated test inbox, and a named verifier who confirms they can read it. No production recipients or credentials. After approval, set matching `LEAD_INTAKE_EMAIL` and `STAGING_LEAD_VERIFIED_INBOX` on the staging Worker and in the GitHub staging environment (verified inbox as a staging secret). The checked-in staging Worker has no default destination. Before the POST the runner requires a receipt-matched miss from the private staff bridge and fresh confirmation from the website Worker that the expected and actual inbox match. The staging Worker repeats the recipient check on the POST before writing or sending. A generic bridge 404 or ordinary Worker health response is insufficient. Do not enable the exercise until the owner separately authorizes the synthetic send. A passing Postmark event means the receiving server accepted the matching message; the named verifier must still confirm the exact synthetic receipt in the inbox.

The check requires the same Worker receipt ID in the staff queue and after closing the synthetic lead; no backend submission can satisfy it. It makes at most two posts with the same synthetic identity and does not retry an unconfirmed notification. The separate `STAGING_LEAD_THROTTLE_EXERCISE=true` Nest honeypot test does not prove the public Worker's rate limit; verify that independently on staging with approved isolated fixtures.

```sh
export TROVAN_RELEASE_TARGET=staging
export STAGING_FRONTEND_URL="https://customer-stage.trytrovan.com"
export STAGING_BACKEND_URL="https://<render-backend-host>"
export STAGING_ROUTING_SERVICE_URL="https://<render-routing-host>"
export STAFF_FRONTEND_URL="https://staff-stage.trytrovan.com"
export PLAYWRIGHT_BASE_URL="$STAGING_FRONTEND_URL"
export PLAYWRIGHT_SKIP_WEBSERVER=true
export LAUNCH_AUDIT_API_URL="$STAGING_BACKEND_URL"
export LAUNCH_AUDIT_AUTH_TOKEN="$STAGING_AUTH_TOKEN"
export WORKOS_TEST_AUTH_ORIGIN="https://<exact-reviewed-workos-authkit-host>"
export STAFF_WORKOS_TEST_AUTH_ORIGIN="https://<exact-reviewed-staff-authkit-host>"

npm run launch:env-status
node scripts/verify-hosted-workos-config.mjs
node scripts/staging-smoke-preflight.mjs
npm run staging:smoke
ROUTING_SERVICE_URL="$STAGING_ROUTING_SERVICE_URL" STAGING_OPTIMIZER_ORGANIZATION_ID="<verified synthetic tenant UUID>" npm run smoke:optimizer
TROVAN_REQUIRE_HOSTED_CUSTOMER_WORKOS=true TROVAN_REQUIRE_HOSTED_STAFF_WORKOS=true \
  npm run test:e2e -- e2e/workos-hosted.spec.ts e2e/workos-staff-hosted.spec.ts --project=chromium
```

Acceptance requires the exact release SHA in frontend metadata plus backend and routing health, 200 responses from runtime and health checks, a 200 readiness response only when every pilot-critical dependency is available, road-network optimizer provenance with no fallback, authenticated dispatcher and driver workflows, tenant denial, a record created before WorkOS logout and read back through a newly authenticated browser session, lead persistence plus Postmark delivery/bounce readback, and proof-file persistence. The R2 smoke's byte-verified round-trip does not substitute for the separately approved [proof-file recovery drill](runbooks/staging-proof-recovery.md). Also verify webhook/API-key/Socket.IO security, Stripe test procedures, protected metrics, and `sitemap.xml` returned as XML. SMS is intentionally outside the pilot gate.

Store the approved disposable outbound receiver URL as the protected staging secret `STAGING_WEBHOOK_RECEIVER_URL`. The smoke preflight checks that it is configured but does not prove a successful outbound delivery. Production promotion also requires the separately reviewed `exercises.routeDay.checks.outboundWebhookDelivery` evidence from the [same-SHA staging route day](launch/assisted-pilot-operations.md#protected-staging-route-day-rehearsal). Do not substitute a production destination or attach receiver credentials to the evidence.

Strict smoke obtains the optimizer's organization header from the authenticated synthetic dispatcher identity; the service still rejects unscoped solves. Use the same synthetic tenant when running the standalone optimizer smoke. See [local road-network sizing](runbooks/staging-road-fixture.md) for the reproducible Kansas City graph and runtime memory check.

### Hosted sign-in harness safety

`e2e/workos-hosted.spec.ts` and `e2e/workos-staff-hosted.spec.ts` exercise the separate customer and staff WorkOS apps. In the protected GitHub **staging** environment, use these inputs:

| Scope | Variables (reviewed HTTPS origins) | Secrets (disposable staging identities only) |
| --- | --- | --- |
| Customer | `FRONTEND_URL`, `BACKEND_URL`, `WORKOS_TEST_AUTH_ORIGIN` | `WORKOS_TEST_EMAIL`, `WORKOS_TEST_PASSWORD`, `STAGING_EXPIRED_AUTH_TOKEN` |
| Staff | `STAFF_FRONTEND_URL`, `STAFF_WORKOS_TEST_AUTH_ORIGIN` | `STAFF_WORKOS_TEST_EMAIL`, `STAFF_WORKOS_TEST_PASSWORD`, `STAGING_AUTH_TOKEN`, `STAGING_DRIVER_AUTH_TOKEN` |

For protected required-mode runs, supply separately issued Cloudflare Access application sessions:

| Secret in the protected staging environment | Exact origin |
| --- | --- |
| `TROVAN_STAGING_CUSTOMER_ACCESS_SESSION` | `FRONTEND_URL` |
| `TROVAN_STAGING_STAFF_ACCESS_SESSION` | `STAFF_FRONTEND_URL` |
| `TROVAN_STAGING_API_ACCESS_SESSION` | `BACKEND_URL` |

Each secret is a JSON object with only `origin` (exact HTTPS origin, no trailing slash), `authorization` (that application's `CF_Authorization` value), and `binding` (the corresponding `CF_Binding` value). Use only an approved disposable staging Access tester. Do not use a production, administrator, or team-domain/global cookie or a WorkOS storage export. Keep binding enabled, use an application/policy session of at most eight hours, and issue and insert the pairs through the approved secret process shortly before the run. Never print, attach, or commit them; clear staging CI copies or revoke the disposable session after verification. Preflight rejects missing, wrong-host, expired, or overlong pairs; Cloudflare performs actual validation. Each Chromium context starts with only its application and API's secure, host-only, HttpOnly cookies. No deploy step or unrelated suite receives the browser secrets.

Keep the customer, staff and API hostnames on the same staging site's HTTPS domain so the browser can send the API cookie on sibling-origin requests without relaxing browser cookie settings. At the staging Access edge, configure credentialed **preflight responses only** for the two exact app origins, matching the API's allowlisted CORS methods and headers. Confirm that actual unauthenticated API requests still fail; never bypass Access for those requests. [Access session and binding cookies](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/) · [Access CORS](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/cors/).

Use the exact independently reviewed AuthKit origins, not a wildcard or an origin learned from a redirect. App and API origins must be distinct HTTPS origins without paths, queries or embedded credentials. For a manual run, pass `LAUNCH_AUDIT_AUTH_TOKEN` as the existing staging customer token to the browser harness. The staff credential must belong to an approved disposable operator in the internal staging organization, using the separate staff WorkOS app. It does not replace MFA, staff allowlisting or the signed revocation subscription.

In `deploy-and-verify` mode the protected staging workflow validates both sets of inputs before any provider deployment. In `verify-running` mode it performs the same preflight before the tests; `activate` runs neither preflight because an empty bootstrap cannot provide live application sessions and activation cannot record a verified SHA. The preflight checks origin separation and local configuration and never prints values. Both hosted browser runs are mandatory before recording the verified staging SHA. Missing or invalid required inputs fail the gate; unconfigured local preview runs still skip the hosted cases explicitly. Hosted staging runs only the provider-backed browser specs; the full preview-fixture suite remains in release PR CI and never runs against a deployed environment with live tokens. Strict staging smoke remains responsible for the road-network optimizer and other provider checks. The helper checks origin before credential entry and after callback, pins authenticated API requests, and disables traces/screenshots/videos. Credential-bearing browser contexts are closed before Playwright's error artifact collection.

The customer test also uses real staging dispatcher and driver sessions in separate browser contexts. It requires successful live dispatch-board and driver-manifest reads, and a driver navigating to the dispatch URL must land in the driver workspace without seeing the dispatcher board. It does not perform customer-data mutations or reuse the preview fixtures.

The staff test opens the staff portal via WorkOS, requires an authorized, no-store organization-list response, requires 403 for valid customer/driver fixture sessions, follows the WorkOS SDK logout endpoint back to sign-in on the staff origin, and requires the prior staff token to receive 401. This checks logout-driven revocation, **not** independent delivery of WorkOS's signed revocation webhook; run and record the disposable-session provider event separately. It also does not enable or prove full staff customer-workspace support.

### Manual scoped Staff support read

After separate approval, on an already-running protected staging release with support reads configured, run `node scripts/staging-staff-support-smoke.mjs --execute` outside CI. This is not a deployment command and does not enable any feature. It starts and revokes one temporary, audited support session; it must not be run against production or a real customer workspace.

- Set `TROVAN_RELEASE_TARGET=staging` and set both `RELEASE_SHA` and `TROVAN_STAGING_SUPPORT_READ_APPROVED_SHA` to the confirmed, approved hosted commit. Supply the approved `STAGING_BACKEND_URL` and the existing protected staging Access origin and machine credentials.
- Independently pin the existing three synthetic fixture organizations and the exact disposable operator's application user UUID in `STAGING_FIXTURE_STAFF_USER_ID`. Supply the disposable WorkOS-backed application sessions via `STAGING_OPERATOR_AUTH_TOKEN` and `STAGING_AUTH_TOKEN` through the approved secrets process, not command arguments or shell history. The primary owner/admin session must be from the synthetic target organization. The command is not a WorkOS sign-in replacement.
- The command checks the running SHA and protected admission, then reads the scoped profile and its start/profile audit summaries. It requires confirmation of the same 15-minute session's revocation, denial of its availability after exit, and the unchanged SHA. The result contains no user, organization or session IDs, customer fields or credentials. If closure is unconfirmed, reconcile only the disposable exercise using its generated ticket reference before trying again; do not retry an uncertain start.

This API receipt is partial evidence only. Independently prove the hosted Staff browser workflow, foreign-tenant denial, expiry enforcement, the end audit entry and the approved edits with fresh-session readback. Do not mark the full support release gate passed from this receipt or enable Staff mutations.

The automated harness exercises the approved AuthKit email/password test flow. If a fixture requires an MFA challenge or an external identity-provider redirect, this harness fails closed; do not weaken staff MFA or relax origin checks to make it pass. Record the provider-approved test path and separately verify real staff MFA before production.

The test attempts to revoke its temporary API key on early failures as well as the happy path, using only already-issued disposable sessions. If every known session is unusable, it records a `cleanup-required` annotation with the synthetic key ID; the operator must revoke that key. An ambiguous create response without a readable key ID still requires inspection of the disposable test account. Browser contexts are closed on every exit. This does not prove hosted cleanup or all product CRUD persistence until the real staging run completes.
