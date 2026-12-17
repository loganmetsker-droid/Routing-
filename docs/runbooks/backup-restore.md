# Backup And Restore Runbook

## Detection

- Planned release with schema changes.
- Suspected destructive write, data corruption, or failed migration.
- Restore drill request before public launch.

## First Checks

1. Confirm the latest Postgres backup timestamp and retention policy in the hosting provider dashboard.
2. Confirm the independently recoverable object copy, retention and lifecycle policy for proof artifacts and exports. Do not assume that an R2 bucket supports object versioning. See [staging proof recovery](staging-proof-recovery.md).
3. Confirm Redis is treated as disposable cache/queue state unless a provider-specific persistence mode is enabled.
4. Record the exact app version, migration version, and database backup id before changing anything.

## Preflight Commands

Read-only **after** approval to probe the protected, already-running staging stack. Load the reviewed environment from [staging setup](../staging-setup.md), including the exact expected `RELEASE_SHA`, four origins, and the tightly scoped machine credentials. Do not fall back to `curl -f`: an Access redirect is not an application 200.

```sh
export TROVAN_RELEASE_TARGET=staging
node scripts/verify-release-health.mjs
node scripts/verify-release-identity.mjs --once
```

## Restore Drill

Optional local rehearsal: `npm run test:integration:p0 -- --restore-rehearsal`. After populating a
disposable PostGIS container with synthetic route, job and session data, this
uses `pg_dump` and `pg_restore` into a separate database and compares migration,
route/job ownership, and session revocation evidence. A fresh **local** app then
serves the restored copy: a newly logged-in owner must read the same job, the
other tenant must have a working session but cannot list/read that job, and
the exact pre-backup token revoked by the source app must still receive 401.
The verifier checks the database name and a run-specific marker before and
after starting the app. Temporary bearer challenges travel only through child
IPC, not through logs or the dump. The archive and both databases are discarded
with that local container. This is not a provider backup, contractual
retention/RTO measurement, or hosted WorkOS acceptance.

**After a real restore:** a point-in-time copy cannot contain revocations,
suspensions or deletion requests that happened *after* its recovery point.
Keep the recovery environment private; separately reconcile those later events
with the authoritative systems and obtain owner review before allowing traffic.
Do not treat equality with the backup, or the local pre-backup revocation test,
as evidence that newer user-access decisions survived.

1. Restore the selected Postgres backup into an isolated staging database, never over production first.
2. Use a separately authorized, protected recovery runtime for the restored database. Confirm the effective database identity/role from that runtime with the independently copied restore-target/role pins and the [read-only migration plan](migration-recovery.md#exact-sha-staging-migration-gate) in **upgrade** mode for the restored schema. Do not aim an empty-schema preflight at a restore, rely on a dashboard label or use the original backend/API URL. Do not attach production queues, webhooks, mail or proof storage. A degraded result because a provider is intentionally disconnected is **partial**, not ready.
3. If the backup predates the build, first inspect the migration ledger in read-only plan mode. No migration runs as part of restore approval. Obtain a separate exact-SHA plan/target/backup approval if a forward migration is necessary.
4. Test **the isolated recovery runtime**, not the main staging URL: fresh session for synthetic tenant A reads the precise representative job; valid synthetic tenant B gets its own list but no A records (404 for A’s job); the pre-backup revoked A session receives 401; and a representative proof reads back with the expected digest. Capture sanitized results, IDs, backup timestamp, drill times and release identity. Keep the active staging Worker and traffic untouched. Never run the table-clearing seeder on a restore to manufacture these fixtures. Broad smoke writes, sends, fixture setup and cleanup need their own scope; do not substitute them for verified restored data.

5. Verify representative data: organizations, users, jobs, routes, drivers, vehicles, customers, webhooks, API keys, subscriptions, and tracking links.

## Verification

- Restored backend reaches readiness.
- WorkOS-authenticated user sees only their organization data.
- Route optimization and public tracking still work.
- API keys remain hashed and revoked keys stay rejected.
- Webhook signing secrets and subscription records are present without exposing raw secrets in logs.

## Escalation Threshold

- Escalate immediately if a backup cannot be restored into staging or if restored data crosses organization boundaries.

## Restore Vs Forward-Fix

- Prefer forward-fix for non-destructive application bugs.
- Restore only for destructive writes, corruption, or a migration that cannot be safely repaired in place.
