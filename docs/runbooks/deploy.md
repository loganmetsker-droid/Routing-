# Immutable Release Runbook

## Release candidate

Start from the local safety snapshot. The candidate may contain application code, migrations, configuration, required public assets, tests, and runbooks only. Do not include `.tmp`, screenshots, traces, audit captures, test results, local databases, or generated reports other than the canonical launch-audit report.

```sh
npm run release:snapshot
npm run release:build-candidate
node scripts/release-candidate-check.mjs --directory /absolute/path/to/candidate --verify-integrity
node scripts/release-candidate-check.mjs --directory /absolute/path/to/candidate --expected-content-sha256 <reviewed-digest>
```

The snapshot writes a tracked diff, a tarball of non-secret untracked files, hashes, and a manifest outside the repository. The candidate export records sorted file paths, byte counts, SHA-256 hashes, and executable flags. Save the printed content digest separately when handing off a reviewed export. After any source change, rebuild into a new directory and review the new digest. A path-only check is available for historical exports; it does not verify content.

This digest identifies a local source export, including any selected uncommitted changes. It is not a Git commit, signature, or approval to promote. Staging and production still require the same reviewed Git SHA and their own release evidence.

## Local gate

```sh
npm ci
git diff --check
npm audit --omit=dev --audit-level=high
npm run build
npm run lint --workspace=frontend
npm run test --workspace=backend
npm run test --workspace=frontend -- --run
python3.11 -m pip install -r routing-service/requirements-dev.txt
python3.11 -m pytest routing-service/tests
npm run test:e2e -- --project=chromium --retries=0
```

Run the isolated driver workflow three consecutive times before the full Playwright command. CI enforces this sequence using a different loopback frontend, mock API and artifact directory per attempt. There are no automatic retries in these four runs; a failure blocks the release instead of counting a later attempt as a pass. The browser fixtures do not exercise hosted WorkOS or backend persistence. CI also applies migrations to an empty Postgres database.

After building both frontends, run `node scripts/verify-cloudflare-asset-sizes.mjs frontend/dist frontend/dist-staff`. Both Workers upload their configured asset directory, including unreferenced files copied by Vite. [Cloudflare's limit](https://developers.cloudflare.com/workers/platform/limits/#static-assets) is 25 MiB per static file. Keep original captures in the approved source/archive outside the served directory; do not swap a published video for a different cut or change its public URL to pass the check. Both CI and the release workflow validate the built files before any deployment starts.

The Playwright preview server builds its mock-auth bundle into `frontend/.tmp/playwright-preview-<port>`, separate from the production `frontend/dist` bundle. Keep the preview server running for the browser gate; a production frontend build during that run must not replace the test bundle. These generated preview files are Git-ignored and must not enter the release candidate.

Before hosted smoke, verify the candidate uses `GEOCODING_PROVIDER=mapbox`, `ROUTING_MATRIX_PROVIDER=osrm`, `ROUTING_MATRIX_ALLOW_FALLBACK=false`, a non-public matrix base URL, an error-monitor destination, and a valid access-code encryption key. If legacy plaintext access codes exist, run and verify the guarded access-code backfill before onboarding.

## Staging deployment

1. Protect GitHub `main` with reviewed PR merges and the required **Trovan Release Gate** check; inspect the hosted rule and bypass actors. The public branch API reported `protected: false` on 2026-11-13, so promotion is currently blocked until this is configured and verified.
2. Select a full 40-character SHA reachable from protected `main` whose exact commit has a completed, successful **Trovan Release Gate** push run. The verifier checks the job on that exact run attempt and requires each named build, audit, test, migration, and browser gate to have completed successfully, with the three-run driver gate before full Playwright. A green job with missing or skipped checks, a PR-only run, or a workflow-dispatch run does not qualify.
3. Run **Promote Trovan Release** with `target=staging`. Its trusted-main preflight checks branch protection, ancestry, and the exact CI run before checking out the requested SHA or executing release scripts with provider credentials.
   Configure the existing GitHub `staging` and `Production` environments with an individually named required reviewer and a single deployment branch rule for `main` (not a tag or wildcard). Disable administrator bypass in the settings and verify those controls independently before adding release secrets. Start a new workflow dispatch from `main` for each promotion or retry. The runtime check uses GitHub's environment and review history to require a matching approval for that run and target; it does not replace platform protections or authorize a provider change.
4. The workflow retains current Cloudflare and Render versions before any rollout. It triggers the optimizer, waits for that exact Render deploy to be live, then triggers the API and waits for its exact deploy. It checks API readiness and both serving SHAs before either Cloudflare Worker is deployed. Hosted smoke follows.
5. After hosted tests and evidence upload, the workflow re-reads all four release identities once. A failed or mismatched response withholds the verified staging record; it is not retried into a pass. The record binds the release SHA to the fresh GitHub workflow attempt and the retained evidence artifact ID. A downloadable artifact alone is not that record. This recheck confirms the observed release at the end of the run, not continuous availability. Save the artifact, attempt URL and verified release SHA in the release checklist.
6. Complete the restore, R2 recovery, rollback, alert, security, billing, privacy, and legal gates.

Database migrations run in Render's pre-deploy step. A failed migration must prevent the backend version from becoming healthy. The application start command never runs migrations.

Confirm the hosted service has its approved pre-deploy command and auto-deploy is off; issuing an exact-commit API deploy does not turn off auto-deploy. An accepted/queued response is not a serving deploy. If Render reports a migration failure, another commit, a queue response without a deploy ID, or the bounded wait expires, keep the Cloudflare Workers unchanged. Use the already-retained rollback artifact and inspect provider state before retrying. The workflow does not retry a trigger, cancel a provider deploy, revert a migration, or roll back automatically. The optimizer might already be live if the API subsequently fails.

## Production promotion

1. Require approval on the protected GitHub `production` environment.
2. Promote the exact SHA proven in staging.
3. Verify readiness, WorkOS login/logout, lead capture and Postmark delivery, XML sitemap content type, release bundle hash, and absence of preview flags.
4. Close the synthetic lead and remove test customer records.
5. Retain the captured previous Cloudflare and Render versions as rollback targets.

Before replacing the protected-main checkout with the requested SHA, the workflow verifies GitHub's current staging record, successful release workflow attempt on main, required job steps in order, and matching unexpired evidence artifact metadata. Put the exact attempt URL from the verified staging record (`https://github.com/OWNER/REPO/actions/runs/RUN_ID/attempts/1`) into `stagingEvidenceUrl` in the protected operations manifest. A legacy green record without an attempt or artifact, a superseded or inactive result, and a manifest pointing to another run are not acceptable. Start a fresh approved staging verification instead. Metadata checks do not replace an operator's review of the linked evidence.

The customer and staff release builds ignore all dotenv files and take only the workflow's reviewed inputs. Configure `BACKEND_URL` as the exact HTTPS API origin and, if needed, `WEBSOCKET_URL` as a separate HTTPS or WSS origin; otherwise the customer socket uses the same backend. Production sockets do not opt into cross-origin browser credentials. Missing or invalid inputs stop the build before any provider deploy. This does not change the standalone marketing build or local development defaults.

Do not enable public checkout, SMS, a free trial, or automated entitlements for this release.

## Failure

Stop promotion when any release, hosted, operations, security, or legal gate fails. For schema-compatible failures, redeploy the recorded previous Cloudflare and Render versions. Restore the database only for corruption or a destructive migration and follow `backup-restore.md` and `rollback.md`.
