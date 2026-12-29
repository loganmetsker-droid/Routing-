# First fleet: local acceptance, not a production launch

**Release boundary:** no existing job or profile is automatically trusted on upgrade. Coordinate the new schema, API **and queue workers** before enabling writes in any future approved staging promotion. Do not mix an old publisher with the new UI or treat a schema downgrade as a safe operational rollback; an old binary does not enforce this policy. Preserve approvals/audit evidence before any separately approved recovery action. No hosted change is part of this rehearsal.

**Cargo checkpoint:** the planning rehearsal now creates an unconfirmed draft, checks the non-waivable cargo blocker and zero operational writes, confirms one job in the browser and another with an approved fleet profile, and signs in again before re-solving. The fallback branch additionally checks that editing a confirmed load and changing it back does not revive the approval. Run `node scripts/rehearse-first-fleet-cargo-guards.mjs` on the same disposable native stack for the separate dispatcher, tenant, stale-write and queue regression tests. Neither command substitutes for the successful `--road` journey.

An operator runs this rehearsal. No prospect needs to install Trovan, upload their own records or operate a practice dispatch. Use a clean checkout of the reviewed commit and the synthetic [CSV fixture](../../e2e/fixtures/first-fleet-jobs.csv). These commands must never point at a customer, an existing database, or a hosted service.

## Before running

1. Record `git rev-parse HEAD`. Install the lockfile dependencies if needed, then run `npm run build --workspace=backend` from this exact checkout. A compiled backend from a different commit is not evidence.
2. Have local PostgreSQL with PostGIS 3 (including `initdb`, `pg_ctl`, `psql`, `pg_dump`, `pg_restore` and `createdb`), Redis server/client, and a Playwright-compatible Chromium. Set `FLEET_PG_BIN` to the PostGIS-enabled binary directory if it is not first on PATH. Set `PLAYWRIGHT_CHANNEL=chrome` for an existing Chrome installation. Do not supply database URLs, API keys, email, accounts, tokens or a remote Docker host.
3. Leave local dotenv overrides out of the checkout. The runner allocates separate loopback ports, an empty randomly named database, an independent Redis and local proof storage. Migrations apply only inside that stack. Only its own services/files may be cleaned up. To save synthetic driver screenshots, optionally set `FLEET_EVIDENCE_DIR` to an **existing private directory outside the checkout**; each run makes a unique child directory.

## Run the case that answers your question

| Command from repository root | What a pass establishes | What it cannot establish |
|---|---|---|
| `node scripts/rehearse-first-fleet-import.mjs` | Sign in through the real app. Invalid second CSV row produces zero writes; repair and import via keyboard. Two HTTP creation receipts match persisted IDs, tenant, coordinates and windows. A separate browser session reads both. An unavailable optimizer cannot create or assign a legacy dispatch route. | A request payload or preview alone is not persistence. No road optimization or dispatch occurs here. |
| `node scripts/rehearse-first-fleet-planning.mjs` | Download the actual template from Jobs using the keyboard. Reject a damaged copy, import the original bytes, then verify both jobs’ measured pallets in PostgreSQL and in a separately signed-in browser. Plan those jobs without patching their cargo. With the isolated depot, vehicle and driver, the real planner keeps the estimated draft reviewable but refuses publication, leaving no operational routes, versions, assignments or run stops. | This is a **negative** safety gate. It must not pass merely because a network request failed or an unrelated validation rejected the body. |
| `node scripts/rehearse-first-fleet-planning.mjs --candidate-road` | With the checkout solver and pinned Kansas City graph, verify the two staggered vehicle shifts, then download and import the unchanged CSV, confirm cargo, plan from 08:30 Central, publish and start. Service both jobs in the driver UI. Check four dispatcher downloads, close the route and read both completed jobs in another session. | Local route-event clock only (see below). Missing images, a failed road probe or an incomplete readback are not a pass. |
| `node scripts/rehearse-first-fleet-restored-proof.mjs --same-jobs` | Run that entire candidate journey and capture its database and four exact proof objects. Shut down the source, restore into a separate empty cluster, and compare original route/job/stop IDs, outcomes, file lengths and SHA-256 values through a fresh dispatcher login. Check anonymous and other-company denial and missing objects before restoring each file. | Uses only disposable local PostgreSQL, local-config login and local files. Does not establish hosted isolation, R2 recovery or recovery time. Never point this at staging. |
| `node scripts/rehearse-first-fleet-planning.mjs --road` | Compatibility mode: same journey, using the original immutable optimizer image, not the checkout's solver. | This one-vehicle rehearsal is not evidence that an old solver handles staggered shifts. Never substitute a compatibility result for an exact-candidate run. |
| `node scripts/rehearse-first-fleet-driver.mjs` | Starts with a synthetic **already-in-progress** route, reschedules one stop through the API, then verifies the assigned driver's real mobile manifest, failure/retry, handling rule, arrival, required drawn signature and two distinct uploads. The correct authenticated dispatcher sees the serviced stop and reads back both named files. The deferred job stays open. | Fixture setup is not evidence of a solve, publish, dispatch or production object storage. |
| `node scripts/run-live-persistence-local.mjs` | H04's local counterpart: customer, vehicle, driver and job survive reload and an independently authenticated session. | Not hosted WorkOS or protected staging. |
| `node scripts/rehearse-first-fleet-academy.mjs` | Customer training, saved progress and fresh owner readback, real roster and failure/retry behavior. | No invitation, external verification or email. |
| `node scripts/rehearse-first-fleet-restored-proof.mjs` | Authenticate against an independently restored PostgreSQL and proof-storage target. Right dispatcher receives original bytes, wrong company cannot retrieve them, no session gets no file. | Not provider restoration, R2 backup retention, or hosted RPO/RTO. |

For the road case the [reviewed fixture](staging-road-fixture.md) must already be available on a **local** Docker socket. The wrapper verifies both original image IDs, OS/architecture, extract identity and an independent solve before using the optimizer. It does not pull, download the latest map, accept estimated travel, apply a risk override, publish ports to the LAN, or enable a hosted provider. Keep a record of the nonzero result if it refuses.

In candidate mode the optimizer runs in the same pinned dependency image, with a read-only, hashed snapshot containing only the enumerated application Python modules. No arbitrary mount path, host port, new image, provider call or paid account is involved. The database and proof bucket here are disposable local fixtures. The customer CSV, its two appointment windows and the production controls must not be edited to make the rehearsal pass.

## Evidence to keep privately

The customer template is fixed to **January 2, 2030**. For the road cases only, the disposable Node test process offsets its route-event clock to that shift and advances it across role changes. The real product has no environment-controlled clock. Authentication, session expiry, SQL time and the computer clock are unchanged. Do not use this local simulation, or its elapsed time, as proof of real-world arrival timing. A protected rehearsal must use an approved service date and actual server time inside the fleet shift; never install the test preload on a hosted server.

**Overnight availability check:** a shift's roster date identifies the day it starts; its driver and any bound truck remain reserved until the scheduled end instant. Use an explicit UTC offset or Z for both shift timestamps (especially in the repeated fall-back hour). An 08:00 default lane may start later after a prior booking, but its original end does not move. Exact end/start handoffs are valid; even a partial overlap on just one resource is not. The solver uses one continuous working interval, not the time on both sides of a break. Drafts are provisional: if someone books a resource after planning, refresh, review the conflicting assignment and solve again. Do not use accepted risk to override a booking conflict. Routes solved before exact return-duration evidence was recorded must be solved again before publication.

The disposable backend suite exercises both DST transitions, overlap/refusal, exact handoff, and two concurrent same-fleet writers. The positive CSV road rehearsal is a different check: use the ordinary unchanged daytime download through driver service and independent dispatcher proof readback. Neither test substitutes for protected staging.

### Retained Docker rehearsal (local only)

If the host lacks native PostGIS, use the pinned, already cached PostGIS image from `scripts/first-fleet-local-stack.mjs` and the two reviewed road images. This mode still needs local `psql`, `createdb`, Redis, Node and Chrome. Verify that Docker Desktop is running on a **local** Unix socket and that this checkout has a current backend build. Use a clean environment, replacing the example socket with the verified local one. No image pulls, external servers or provider credentials are needed.

```sh
env -i HOME="$HOME" PATH="$PATH" DOCKER_HOST="unix://$HOME/.docker/run/docker.sock" \
  FLEET_RETAIN_FIXTURES=1 FLEET_RETAIN_POSTGIS=1 PLAYWRIGHT_CHANNEL=chrome \
  node scripts/rehearse-first-fleet-restored-proof.mjs --same-jobs
```

The harness checks the cluster identity over loopback and inside its own container, then runs matching-major archive tools there. It stops the source before starting the destination. A different cluster ID, empty restore database, one signature with unchanged metadata and stop binding, and four independently backed-up original files are required. A missing object must fail before its bytes are restored. Keep the archive and private working directories protected: even synthetic databases contain session data. Retention leaves stopped containers, volumes and local files in place. Do not share them, re-use them as another run's source or prune them automatically.

By default the rehearsal uses browser import and driver proof flows, with API-assisted setup, planning and dispatch. To test the operator controls on those same two jobs, use the same environment as above and replace the command line with:

```sh
node scripts/rehearse-first-fleet-restored-proof.mjs --same-jobs --browser-actions
```

This mode requires the local road fixture and takes no target, credentials or input file arguments. Setup, the initial blocked draft and negative checks still use fixture APIs. After cargo and signature confirmation, the browser reoptimizes the original draft, reloads it, confirms publication, sends the matching Dispatch card and opens route detail. A separate read must show dispatch without a start. Only then does the browser start the route. After both driver proof flows, a fresh operator completes it from route detail. Each control must produce the expected request for that plan or route; there is no API fallback for those actions. Recovery still checks the same original jobs and proof files in a separate empty cluster.

Both browser variants also download Jobs JSON, proof CSV and Reports JSON by keyboard. The original fleet must see both completed jobs on one route, with evidence tied to the correct stop even if visit order changes. A second synthetic owner gets one pending control job, no proof rows, no route runs and none of the first fleet's IDs. These are local owner sessions; the driver and recovery dispatcher have separate identities.

The two-job recovery check signs out a working dispatcher before backup, then compares full audit and membership counts and digests in a new cluster **before** signing in again. The revoked session must still fail for both jobs, the route, proof files, queue and report. A separate, still-valid foreign dispatcher must see no visits and cannot fetch the original files. The fresh dispatcher must see the original proof counts and report after the file copies. Keep only the synthetic object binding receipts (ID, stop, type, length and digest) as evidence, never session data or proof contents. These checks do not prove hosted backup retention, device behavior or a recovery time commitment.

Run a **separate correction case** under the same local-only prerequisites and retention controls. Use a fresh, private evidence directory for each invocation. Do not replace the unchanged control with this case.

```sh
node scripts/rehearse-first-fleet-restored-proof.mjs --corrected-stops --browser-actions
```

After a road-ready draft, the rehearsal changes one address and its pin, and moves only the other pin via authenticated local API calls. The first requires a new signature decision; the second retains its existing policy. Stale publication must fail with no operational writes. The browser solves twice before publishing. Verify the two current source IDs remain stable, a fresh planner reads them, and each driver's Open map link points to the corrected coordinates without visiting a map provider. In the source and restored databases only the new sources may be linked to those visits. The two original sources must remain intact as history. Match receipts by job ID, not CSV position or solver order. The optional private receipts include retired and active source IDs, not addresses.

All road modes simulate the 2030 route-event clock, not the authentication clock. They exercise local login and filesystem proof storage, not protected staging, hosted identity or cloud object recovery.

For each invocation record exact commit, UTC time, exit code, selected case, expected outcome and the redacted checkpoints. Never archive full request headers, credentials, real customer records or production downloads. If a case fails, distinguish a product fault, a broken fixture, an unavailable prerequisite, and an unapproved external action. Do not retry a real external write to fill an evidence gap.

For the next phase see the [protected staging decision](first-fleet-staging-decision.md), [four hosted cases](first-fleet-hosted-cases.md), [company boundaries](first-fleet-company-boundaries.md), [recovery runbook](backup-restore.md), and [operator-led customer onboarding](operator-first-fleet-onboarding.md).
