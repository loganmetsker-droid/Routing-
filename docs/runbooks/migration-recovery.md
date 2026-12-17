# Migration Recovery Runbook

## Detection

- Migration fails during deploy.
- Backend readiness fails after migration.
- Rollback is blocked because the schema is no longer compatible with the previous app version.

## First Checks

1. Stop promotion and pause further deploys.
2. Capture the failing migration name, SQL error, backend release id, and database backup id.
3. Check whether the failed migration is additive, destructive, or partially applied.

## Preflight Commands

Run locally before shipping migrations:

```sh
export PATH="/Users/logan/Desktop/Local LLM/.local/node-v24.15.0-darwin-arm64/bin:$PATH"
npm run build --workspace=backend
npm run test --workspace=backend
```

Before the **first** migration on an approved fresh staging database, run the
read-only probe from the reviewed backend image on the staging network. Inject
`DATABASE_URL` from the protected staging secret store. Set
`TROVAN_STAGING_DB_EXPECTED_TARGET` from the independently reviewed staging
target: a PostgreSQL URL containing the login, host, port and database, but no
password or query options. For example:

```sh
# Example values only; a pooler login can differ from the PostgreSQL role.
export TROVAN_STAGING_DB_EXPECTED_TARGET='postgresql://stage_login@stage-db.example.invalid:5432/trovan_staging'
export TROVAN_STAGING_DB_EXPECTED_ROLE='stage_role'
# In the built backend image's working directory:
node run-migration.js --preflight-staging
```

Use `DB_SSL_CA_PATH` if the endpoint needs a provider CA. The probe verifies
certificate and hostname, checks the server's database and role and the default
`public` schema, confirms the required PostGIS and uuid-ossp extensions are
available, and rejects application relations already present in that schema.
It uses a read-only transaction and rolls it back; it does not load dotenv,
create extensions, add migration metadata, or run migrations. It reports only
the verification result and server version, not connection details.

A green receipt does not prove extension creation privileges, backup/restore,
or that the provider project is staging: confirm the resource identities in
the provider, verify backup and restore separately, and obtain a distinct
approval before any migration. If the target or schema fails the probe, stop
and reconcile it; do not bypass the probe or empty an existing database. Do
not omit `--preflight-staging`: running the command without it executes the
legacy migration path outside staging. The staged image refuses that legacy
command.

### Exact-SHA staging migration gate

The staged image also includes `node staging-migration.cjs --plan`. Run it
from the candidate's staging environment, against the same pinned DB/TLS inputs.
Set `TROVAN_STAGING_MIGRATION_SCHEMA_MODE=fresh` for a brand-new schema or
`upgrade` for a previously migrated staging database. Check the plan's SHA
against the intended [Render deploy commit](https://render.com/docs/environment-variables#render_git_commit)
and record the pending migration names. Do not override the provider SHA.
Planning does not require write approval and uses a rolled-back read-only
transaction, including on upgrade. Unknown, reordered or ahead ledgers stop
the deploy; this command does not infer or fake a historical baseline.

Only after independently confirming this is the staging database, recording
the backup/recovery plan, and receiving separate approval to migrate that
exact SHA, pin it as `TROVAN_STAGING_MIGRATION_APPROVED_SHA`. For the approved
deployment, the staging API's [pre-deploy command](https://render.com/docs/deploys#pre-deploy-command)
is `node staging-migration.cjs --apply`. Keep it absent on initial bootstrap.
Set the correct schema mode and coordinate the switch from bootstrap to serve
with that one approved deployment. For the first fresh database use the
[protected initial activation path](../staging-setup.md#provisioning). Verify
the stage network and certificate chain also work from the pre-deploy
instance. Do not copy these settings to production or leave a prior review
treated as authority for a new SHA.

Set `RENDER_STAGING_WORKSPACE_ID` in the protected GitHub staging environment
to the independently confirmed **separate** Render workspace ID. The release
workflow reads both service records before either deploy. Both must be
Git-backed private services in that workspace with auto-deploy off, and only
the API may have the guarded hook. Pin `TROVAN_IMAGE_MODE`,
`TROVAN_STAGE_PHASE`, schema mode and approved SHA directly on the staging
API service. These are the only environment values the gate reads, using
[Render's API](https://render.com/docs/api); it does not retrieve the DB URL
or credentials. It checks the API a second time before its deploy, while the
in-image hook remains responsible for checking the actual connection and
approval at apply time. Initial bootstrap is not a promotion run.

Apply rechecks the SHA, database, role, schema and migration history; takes a
transaction-scoped, nonblocking lock against a second staging migrator; and
validates results before committing on the same connection. An existing
migration ledger must match an exact prefix of the reviewed chain. Ordinary hosted
application boot does not install PostgreSQL extensions; the initial migration
explicitly owns the required extension creation.

After a timeout, ambiguous output, or first-run retry, keep ingress protected
and reconcile using `--plan` and provider backup evidence before doing anything
else. After a successful first apply, use `upgrade` to inspect the resulting
ledger; a repeated `fresh` run will fail and must not be forced. If the schema
already matches and the exact release is serving, use `staging_mode=verify-running`
against that same SHA; it does not trigger another provider deployment or
migration. If the schema matches but the release is not serving, recover
using a separately approved exact-SHA roll-forward or restore instead.
No staged write run has been exercised under the current approval to
perform read-only checks.

Run against staging after applying migrations:

```sh
curl -fsS "$STAGING_BACKEND_URL/api/health/readiness"
npm run smoke:staging
ROUTING_SERVICE_URL="$STAGING_ROUTING_SERVICE_URL" npm run smoke:optimizer
```

## Recovery Steps

1. If the migration is additive and partially applied, write an idempotent forward-fix migration using `IF EXISTS` or `IF NOT EXISTS` guards.
2. If the migration is destructive and failed mid-flight, restore the latest verified backup into staging and reproduce before touching production.
3. If the app is down but data is intact, deploy a compatibility patch that can run against both old and new schemas.
4. Keep public traffic on the known-good app/database pair until readiness and smoke pass.

## Verification

- `npm run test --workspace=backend` passes after the migration patch.
- `/api/health/readiness` passes against the migrated database.
- Staging smoke proves auth, metrics, API keys, webhooks, route optimization, and Socket.IO.
- Launch audit proves primary UI flows still load and route optimization is live.

## Escalation Threshold

- Escalate if a migration touches tenant identifiers, billing records, API key tables, webhook secrets, route-run state, or public tracking tokens.

## Restore Vs Forward-Fix

- Forward-fix additive schema drift.
- Restore when destructive migration damage is confirmed or when tenant isolation can no longer be trusted.

## Job revision migration (1790034000000)

The migration is additive. Prefer rolling the application back while retaining
the revision column. Dropping and re-adding the column resets every revision to
1 and invalidates concurrency history; it is not safe while clients can write.
If schema rollback is necessary, stop writers, back up the database, and
invalidate stale edit sessions before re-enabling edits.

The isolated verification command checks the full migration ledger, preservation
of Job business fields during down/up, the initial revision for existing rows,
and an idempotent second migration run:

```sh
# DATABASE_URL must identify an isolated loopback trovan6_audit_* database.
CONFIRM_ISOLATED_MIGRATION_TEST=true node scripts/verify-job-revision-migration.mjs
```

Run the complete migration chain first. The verifier intentionally refuses a
non-loopback database or a database whose latest migration is not AddJobRevision.
