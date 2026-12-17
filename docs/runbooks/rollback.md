# Rollback Runbook

## First 15 minutes — first-fleet incident card

The clock is a triage guide, **not an uptime or recovery promise**. One named responder owns the incident; another person verifies the target if available. Do not request a user’s password or copy a customer payload into the incident log.

| Time | Responder action | Decision / evidence |
| --- | --- | --- |
| 0–3 min | Record first observed UTC, staging vs production, affected surfaces, what the user cannot do, last healthy probe and current release attempt. Stop further rollout/retries and new onboarding **through the authorized operator**; keep protected ingress closed. Inspect health, readiness and runtime separately. | An Access redirect, HTML error, generic 404, partial health or mixed SHAs is not recovery. Page the named owner through the approved incident channel, record acknowledgement and avoid resending queued customer notifications. |
| 3–6 min | Retrieve the **before** artifact for the precise environment/run/attempt below. Record actual live customer and staff Worker version/weights, API/optimizer deploy IDs, schema ledger, graph version and verified previous SHA. | Determine what changed: failed optimizer means the API should not have advanced; failed API migration means the optimizer might already have advanced and both Workers should be unchanged. Verify actual identities rather than inferring from CI status. |
| 6–10 min | Classify application regression vs data/schema vs dependency. Check rollback compatibility, availability of previous verified versions and backup recovery point. | **Application + compatible schema:** authorized operator may restore the named impacted versions (both Workers independently, Render versions as applicable). **Unknown compatibility, corrupted data, unavailable backup or empty prior history:** hold traffic; do not run a down migration, replace the primary DB, or declare a bootstrap version healthy. Restore into isolation or plan a reviewed forward fix. |
| 10–15 min | Re-read identities and exact build/asset bytes, protected ingress and readiness. In authorized staging use synthetic tenant A + B, a revoked session, and a proof download. Confirm the applicable worker/queue and road-provider probes. | Capture time and *observed result for each surface*. A failed assertion leaves the incident open and promotion halted. Record last verified state, owner, next checkpoint, missing evidence and next authorization. Use pre-approved staging-only operations for any writes/sends; never transplant staging identities or tests into production. |

**Minimum incident record:** incident ID, environment, detection/ack/decision time, named operator, attempted and known-good SHA, provider IDs and traffic weights, migration ledger/restore point, scope of authority, exact checks with timestamps and pass/fail/not-run, resolution owner, and user impact. No keys, cookies, message bodies, driver coordinates or real proof files. Capture a delegated handover if the incident extends beyond 15 minutes.

**What the local drill can establish.** The opt-in PostGIS drill in [backup and restore](backup-restore.md) restores synthetic data into a **new** database; it is not a rollback on Render, a Cloudflare traffic switch, or customer WorkOS acceptance. These offline fixtures also demonstrate release gates rejecting stale assets/identity, a failed pre-deploy migration and missing readiness. None of them calls a provider:

```sh
node --test scripts/capture-release-versions.test.mjs scripts/verify-release-identity.test.mjs scripts/verify-release-health.test.mjs scripts/render-release-gates.test.mjs
```

Do not claim real R2 backup recovery from an in-process upload/GET. Run the [protected R2 recovery drill](staging-proof-recovery.md) separately only after approval; the recovered bytes, authorized download and independent tenant denial are distinct gates.

## Detection

- Regression after deploy.
- Health failure after release.
- Smoke suite failure after promotion.

## First Checks

1. Determine whether the failure is frontend-only, backend-only, queue/worker-only, or schema/data related.
2. Check whether the current schema is compatible with the previous backend artifact.
3. In the failed GitHub Actions run, [download](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts) `<environment>-rollback-before-<candidate-sha>-attempt-<N>` for the relevant attempt. The release retains an exact six-file allowlist before the first deploy: separate customer and staff Cloudflare histories, each Render service's pre-release live deployment, the attempted SHA, and the receipt. Render uses the [live status filter](https://api-docs.render.com/reference/list-deploys), so recent failures cannot crowd the live ID out of a latest-five page. A successful release separately retains after-deploy history. The attempted SHA is not the previous good SHA.
4. Verify the unpacked artifact using the environment, SHA, run ID and attempt from the trusted GitHub run—not from the downloaded receipt itself:

   ```sh
   node scripts/rollback-evidence.mjs --verify /path/to/unpacked-artifact \
     staging "$ATTEMPTED_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT"
   ```

   This checks the four files and their contents against the receipt without contacting any provider. It rejects missing, changed or extra files, and reports history counts only. File hashes detect mismatches; they are not signatures, provider state or proof of a healthy rollback target.
5. Confirm the chosen IDs against the last **verified** release and current provider dashboards. An empty history is not a rollback target (for example, at initial staging bootstrap). Record affected surfaces and approved targets before changing traffic.

## Immediate Triage

1. Stop further rollout.
2. Revert frontend artifact if the issue is UI-only.
3. Revert backend artifact if schema-compatible.
4. Revert worker artifact if queue behavior regressed.

## Recovery Steps

1. On an approved protected staging rehearsal only, load the staging URLs, scoped Access credentials and test-only identity/provider values as specified in [staging setup](../staging-setup.md). Run the release health and identity checks for the selected rollback SHA:

   ```sh
   export TROVAN_RELEASE_TARGET=staging
   export BACKEND_URL="$STAGING_BACKEND_URL"
   export ROUTING_SERVICE_URL="$STAGING_ROUTING_SERVICE_URL"
   export FRONTEND_URL="$STAGING_FRONTEND_URL"
   # STAFF_FRONTEND_URL is the distinct protected staff origin from staging setup.
   node scripts/verify-release-health.mjs
   RELEASE_SHA="$ROLLBACK_SHA" npm run release:verify-identity
   ```

2. Re-run the strict staging smoke, standalone optimizer smoke with the verified synthetic organization ID, and both WorkOS browser gates using the commands in staging setup. These checks exercise synthetic writes and test providers; do not run them against production. For a production rollback use the approved production readback and scoped smoke procedure in [deploy](deploy.md#production-promotion), never the staging credentials.

3. Keep traffic pinned to the known-good build until the smoke gate passes.

## Verification

- health endpoints healthy
- smoke suite passes
- route optimization is live and not fallback
- API key revoke and metrics-token checks still pass
- audit writes still succeed

## Escalation Threshold

- Escalate immediately if rollback is blocked by schema incompatibility.

## Restore vs Forward-Fix

- Prefer forward-fix if rollback would worsen schema state.
- Restore DB only for corruption or irrecoverable destructive writes.
