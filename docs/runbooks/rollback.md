# Rollback Runbook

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
