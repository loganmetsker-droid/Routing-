# Protected staging: Render database network check

This is an offline review followed by a **separately authorized** hosted test. It is not a deploy, migration, provisioning script or proof of connectivity. Do not import the root Render blueprint. Do not use the failing legacy API or production credentials. A hard $40 all-provider limit is not enforced by this design.

## Boundary to approve before provisioning

- Keep the API private, with auto-deployment off. Use an isolated staging workspace, then a different workspace and database for recovery. The private network can reach same-workspace databases regardless of external firewall rules. Keep untrusted projects out. Do not enable a public API or open the firewall globally.
- Create Postgres only with external access disabled **at creation** (explicit empty ipAllowList). Do not rely on Render's open default. If initial restriction is unavailable, stop. Verify the saved rule. Disable storage autoscaling. Keep Key Value entirely private.
- Render's internal Postgres certificate is self-signed. Do not weaken hostname or chain validation. Use the exact external hostname from the database dashboard, port 5432 and a dedicated direct database login. Never use a raw IP, cached resolved address, internal short name or wildcard. Do not enable unverified TLS or add a CA obtained from an unverified connection.
- Only with separate network approval, permit the exact outbound CIDRs reported for the private service. These are shared by Render customers in the region, **not** dedicated to Trovan. Reject a provider without stable ranges, unreviewed changes or a private-only requirement. Do not guess that a pre-deploy task shares the runtime egress; verify both before a migration. If they differ, stop for review.
- The network check below compares redacted evidence. It cannot authenticate a provider, establish ownership or detect a forged snapshot. Verify the dashboard owner, purpose, region and excluded environments independently. Keep the two inputs outside source control. Do not paste URLs, tokens or passwords.

## Offline check

Use one pair of JSON files per environment. This synthetic example uses documentation-only addresses. Never enter the example in a provider.

Reviewed plan (record exact other workspace IDs and DB hosts to exclude, including staging when checking recovery):

```json
{"purpose":"staging","workspace":"tea-synthetic","service":"srv-synthetic","region":"ohio","host":"dpg-synthetic-a.ohio-postgres.render.com","database":"trovan_staging","role":"stage_user","outbound":["192.0.2.0/24"],"excludedWorkspaces":["tea-other"],"excludedHosts":["db.example.invalid"]}
```

Independently transcribe the service's current outbound list and the database's actual inbound rules (only their CIDRs) into a readback. Do not copy the plan as evidence:

```json
{"workspace":"tea-synthetic","service":"srv-synthetic","region":"ohio","host":"dpg-synthetic-a.ohio-postgres.render.com","database":"trovan_staging","role":"stage_user","port":5432,"outbound":["192.0.2.0/24"],"ipAllowList":["192.0.2.0/24"],"privateService":true,"storageAutoscaling":false}
```

```sh
node scripts/check-staging-db-network.mjs "$reviewedPlan" "$providerReadback"
```

The local policy accepts direct logins, explicit canonical IPv4 /20–/32 ranges only, and databases named trovan_staging or trovan_recovery matching purpose. An empty list is appropriate **before** approval and intentionally not connection-ready. If anything differs, review the source evidence instead of broadening the firewall. This does not configure any resource.

## Separately authorized live checks

1. In the private secret store, pin TROVAN_STAGING_DB_EXPECTED_TARGET independently as `postgresql://ROLE@FULL_HOST:5432/DATABASE` and TROVAN_STAGING_DB_EXPECTED_ROLE as the same direct role. Supply the matching password-bearing DATABASE_URL only as a secret. Leave stage in bootstrap, connector off, migration commands empty. Never call the bare migration runner.
2. For an approved **empty** target, follow the [read-only preflight](migration-recovery.md#preflight-commands) in both runtime and pre-deploy contexts. Verify failed access from a non-allowed source without credentials. A TCP handshake alone is not evidence of permitted database access. Record reviewed SHA, service IDs, rule readback time, TLS/database/role result, extensions and schema state, not raw logs. Stop on unknown output. A DNS failure, reset, refusal, unreachable host, rejected certificate, rejected login and missing database produce separate safe codes. A reset alone does not prove which peer is responsible.
3. A nonempty database must not pass the fresh check. Never reset it. A restored target needs the reviewed schema/ledger and recovery checks instead. Restore only with separate approval, isolated credentials, outbound senders disabled and an independent private proof bucket. Read back the same two synthetic jobs and four proof digests in a new dispatcher session; verify wrong-tenant denial and measure recovery time. Do not cut over.
4. Follow the [decision sheet](first-fleet-staging-decision.md) for approvals and hosted verification. No migration, live email, customer onboarding or restoration is implied.

Provider references: [TLS and external access](https://render.com/docs/postgresql-creating-connecting), [outbound ranges](https://render.com/docs/outbound-ip-addresses), [IP rules](https://render.com/docs/inbound-ip-rules), [recovery](https://render.com/docs/postgresql-backups).
