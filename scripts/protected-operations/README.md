# Protected operations — staging only

This is a **server process** for one approved synthetic fleet. It is not a new customer endpoint,
production flag, public CLI, deployment job or web app. Do not ship the [simulator](../protected-rehearsal/README.md).
Normal Staff/customer builds must not include the command, secrets, simulator or linking code.
Normal support writes and self-serve billing stay disabled. No migrations, automatic extension
installation, identity creation at WorkOS, Stripe edits, email, customer login or service toggle.

## Local verification (no network credentials)

Build the backend from the same sources. Run `npm run test:release-scripts`, the backend suite
with dedicated local PostGIS/Redis, and the two local commands in the simulator README.
The non-browser database run also exercises the protected session with a signed application
token, simulated WorkOS HTTP responses and Stripe reads, and an isolated PostgreSQL connection.
It verifies the normal TLS check **rejects** that connection, then uses a test-only clock/target
for the synthetic exercise. No runtime setting in the protected command selects that path.
The browser run tests the local desk, not hosted AuthKit. Unit tests alone skip PostgreSQL cases.

## Before any hosted use — separate approval required

1. Independently review the source, package and immutable revision. Pin the built artifact digest
   using the supervisor's trusted release metadata; this program compares pins, it does not attest
   the host or validate a signed contract. A reviewer must check the signed document and target
   before setting the order hash. Never let the person submitting a command edit the review,
   access its process environment, supply the executable, or inspect another operator's pipe.
   The supervisor, authenticated input transport and protected networks must be verified separately.
2. Use a **disposable synthetic** customer and separate Staff WorkOS test applications. Pin the
   actual external operator organization on the local operator organization settings. Pin four
   distinct existing Trovan operator identities (preparer, approver, support, Finance), an independent
   recovery owner and an audit reviewer. Each operator needs a current Staff application login,
   a single active TOTP factor and current OWNER or ADMIN membership. The customer must already
   have verified email and active WorkOS membership. No invitation or provider enrollment is sent.
3. Review the exact keys in [policy.mjs](policy.mjs) and [command.mjs](command.mjs). Use an isolated
   staging database on port 5432 with verified TLS and a restricted, non-owner application login;
   no hosted migrations or production credentials. Require a separate recovery point, stop conditions
   and restore drill. Validate privilege scope independently; role-attribute checks cannot prove grants.
4. On the trusted host only, build the exact review object shown in
   [the policy test](../protected-operations-policy.test.mjs), with actual **test** pins replacing every
   example. Use the SHA-256 of the signed document bytes as orderHash. The trusted reviewer sets
   TROVAN_OPERATIONS_REVIEW_SHA256 to `reviewDigest(review(manifest))` and independently pins
   order, revision, release digest and eligible operator IDs. Set a UTC window in milliseconds,
   at most 15 minutes. The process role must match the operator and has a fresh MFA window of at most
   five minutes, further clipped by its grant, app token, provider session and review deadline.
   Use separate injected keys per role; non-Finance processes must not receive Stripe credentials.
5. Only an approved supervisor may launch `node scripts/protected-operations/command.mjs` on a
   dedicated host, **without arguments**. Do not expose it through a shell, general web listener,
   browser, log collector or CI. Use private input and output pipes or sockets, not TTYs, recordings
   or files. No dotenv loader. Process environment must be minimal and sealed by the supervisor.
   The command cannot observe out-of-process environment edits: close the pipe, terminate the
   process if necessary, revoke the session and verify denial independently.

## Protocol and checks

UTF-8 JSON, one object per newline (8192 bytes maximum), one response before the next command.
First message: token (Staff application JWT), totp (fresh six-digit authenticator code), digest
(review SHA). Never log messages, codes, email, provider IDs, grant secrets or confirmations.
WorkOS sessions alone are **not** MFA evidence. The server performs its own
[challenge](https://workos.com/docs/authkit/mfa) and rechecks current session, membership,
factor and owner. No provider error details are returned. First response: ready and expires.

- Enrollment: send action `review` alone. Compare order, owner, revision and operator pins. For
  `prepare` (preparer), `approve` (other person), `execute` (preparer) or pending `revoke`,
  send action, digest, confirmed true and expectedReceipt exactly matching the latest review's
  decisionReceipt (null initially). Review again from a separate authenticated session. Verify
  the exact owner, time zone, single default OWNER membership and the three protected receipts.
  If the owner or the other operator is unavailable, a still-authorized preparer or approver
  with fresh MFA inside the original review window may instead send `reviewWithdrawal` with
  digest. This reveals only the pending decisionReceipt, not owner data. Check it against the
  expected request. This single-use review permits only `revoke` with that expectedReceipt,
  digest and confirmed true, never approval or execution. If the window has closed, stop and
  use the independent read-only audit below.
- Support: same review and enrolled fleet. First complete a successful `review` in this session,
  then send `start` with digest, confirmed true and reason. Each start consumes the review.
  The server retains the capability. Fetch only [allowed reads](actions.mjs).
  For corrections send `preview` with digest, recordId, correction and exact expected/new body.
  Inspect the returned diff, then send the specific action, digest, recordId, proposalId and
  confirmed true, without an editable body. Only customer name, contact, unstarted job label,
  initial eligible driver assignment, and open exception acknowledgment are allowed.
  No outbound fan-out. Send `end` with digest; inspect exit, old-grant denial and audits separately.
- Finance: separately approve the [exact binding tuple](../../backend/src/modules/subscriptions/README.md)
  **after** an owner and signed terms exist. A distinct review window may target an existing
  verified owner; this does not require re-enrollment. Send action (`preview`, `confirm` or
  `inspect`), digest and input. Only confirm includes the one-time preview confirmation inside
  input. Confirm within the same process and MFA session as preview. Check account, test mode,
  selected price, amount, period and customer discount evidence before confirming. Read back
  the receipt in a fresh Finance session; a link is not payment or permission to start service.

On loss of output or any ambiguous result, **stop**. Compare stored receipts and current state
under fresh authority, not repeated writes. After the pinned window or a changed identity prevents
review, use an independently authorized read-only database audit. Do not repin a pending decision,
force-link, retry enrollment under another request, or issue a second grant to compensate for
a lost response. Verify expiry or revocation and retain sanitized audit IDs only. Test denied
cross-organization access, stale revisions, concurrent approvals and restored evidence before
any customer release. A local pass does not authorize or prove any hosted step.
