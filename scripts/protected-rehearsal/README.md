# Protected rehearsal — isolated local verification only

This is a **server-side rehearsal adapter**, not a release target, sign-up endpoint,
hosted approver UI or production exception. It cannot run an actual onboarding.
No application API route, CLI account input, live credential, release build mode or outbound
delivery. Normal staging Staff stays read-only and production support stays closed.

Run from the repository root with a matching built backend, installed workspace
dependencies, no env files, the existing pinned local PostGIS image, and the
repository's Mac Docker Desktop fixture. The second command creates, migrates,
stops and retains **one new local test database**. Do not supply real credentials.

```sh
node --test scripts/protected-rehearsal/policy.test.mjs
env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test \
  FLEET_PG_BIN=/opt/homebrew/opt/postgresql@17/bin \
  DOCKER_HOST=unix:///Users/logan/.docker/run/docker.sock \
  FLEET_RETAIN_FIXTURES=1 FLEET_RETAIN_POSTGIS=1 \
  TROVAN_FIRST_OWNER_FIXTURE_ENABLED=1 TROVAN_PROTECTED_REHEARSAL=local-synthetic \
  node scripts/protected-rehearsal/local.postgres.mjs
```

## Separate local Staff interface

For the integrated test, run the second command above with the additional
environment assignment `TROVAN_REHEARSAL_BROWSER=1` before `node`. Install
dependencies and Chromium separately; the test does not download tools.
Each run initializes a **new** isolated database, stops it and retains it.
Run both commands with and without the browser opt-in to exercise both suites.

Only this test runner opens the desk. It serves three static files from
`staff/` in memory on a random 127.0.0.1 port and closes the listener at
the end of each scenario. The customer portal and ordinary Staff artifacts
do not import this code. No live callback, public URL or role selector exists.
The POST boundary checks the precise loopback origin before translating it to
the reviewed synthetic origin. Never forward, proxy or deploy this listener.

The Playwright harness controls the simulated issuer and separate browser
contexts. It redeems short-lived one-use codes, verifies signed test assertions
and simulates owner lookup and order evidence. Real WorkOS tokens are not
accepted. Signed assertions, API tokens and Staff grants remain server-side.
Only a random HttpOnly session cookie reaches the browser. This is a local
simulation, **not** TLS, WorkOS discovery, hosted authorization or evidence of
two real people signing. The operator role cannot perform enrollment.

Verify the desktop and narrow-screen captures printed by the runner. The
workspace intentionally exercises one synthetic record of each kind. It
fails closed on ambiguous targets and reloads the active session without
repeating writes. Do not retry an uncertain mutation. Check the database
and matching receipts. Sign out or end access before closing; closing a tab
alone does not revoke access. The server enforces every operation, and the
UI rechecks on return and periodically while active. Signing out withdraws the
pinned operator login, including its outstanding authority to prepare or
approve. An interrupted exit locks the desk to reconciliation only: retry
end access and verify the single durable exit receipt. If inspection finds
a target without a corresponding execution receipt, stop and reconcile it
instead of preparing or executing again. Shut down on any
unexpected outbound request, missing audit or ambiguous access state.

## Review and evidence

- The harness simulates a protected test realm using signed, in-memory synthetic
  Staff tokens, a synthetic verified directory/order response and reserved .test
  origins. These are not hosted WorkOS sessions or independent human sign-offs.
  Its SHA plus source fingerprint identifies the local exercise, not a reviewed
  release artifact. No secret or bearer capability belongs in the evidence.
- The server seals one exact request/order, owner and external org, synthetic
  fleet, recovery owner, reviewed revision and candidate hash, role, login and
  authority pins for each participant, and a half-open window of at most 15 min.
  The digest identifies the review; it is **not** an authorization credential.
  The synthetic owner cannot be the internal recovery operator.
- Preparer inspects, prepares, and executes only after a different authenticated
  approver confirms. Either may revoke before execution. Execution checks both
  again. Each submission quotes the last inspected decision receipt (explicit
  null for the first preparation). Compare the stored receipt, actor and expiry
  before commit; a stale tab cannot approve, execute or withdraw a newer step.
  Pending decisions expire at the earliest applicable actor deadline.
  Recovery checks the linked receipts, saved owner and current directory.
  Audit failure (even an omitted insert) rolls back all three records. Never retry an ambiguous
  success automatically: inspect the receipt and membership on a new connection.
  If mismatched or expired, stop and reconcile with the recovery owner. Never
  delete an owner, relink by email or change the window to force recovery.
- One Staff login may open one capability for that exact completed review. The
  stored expiry is the earliest of the Staff token, service limit and window.
  The bound audit records this narrower deadline. Refreshing a token cannot
  extend it, even during a write. Access rechecks the owner, order and receipt
  chain. Directory drift blocks reads and writes but not explicit exit.
  Each read of customer data and each correction must produce the matching
  audit in the same transaction. Exit may be retried against its one receipt.
  If the exit audit fails, do not assume access ended; disable use immediately
  and verify revocation before restoring it. Use only the five explicit
  corrections in policy.mjs. Review the exact before/after values from audited
  reads first. One in-memory proposal per login; refresh or cancellation discards
  it. Confirm by ID without resending editable values. A write still runs all
  service guards, checks for stale data, and verifies its scoped, sanitized audit
  before commit. The assignment fixture uses a job with measured, confirmed
  cargo and checks its persisted assignment. If a reply is lost, reload to check
  the record and receipts. A confirmed exit can be reconciled without another
  end event; clearing a login after expiry does not attest to an early exit.
  No delivery/webhooks or realtime notifications leave this harness.
  End access and verify refusal with a fresh connection. A kill switch blocks
  use but is not revocation; keep it off through expiry if early exit fails.
- The disposable database uses coarse locks and test-only fault injection.
  Do not connect this harness to shared infrastructure. It does not test backup
  restoration, external identity provisioning, real mail, or hosted networking.

Before hosted work: independent review of the exact candidate, a separately
approved isolated adapter/build with verified identity and order sources,
trusted origin and immutable build evidence, named people, service and recovery
owners, expiry, protected network, backup/restore target and bounded cost.
No hosted deployment, data change, or budget is authorized by this exercise.
