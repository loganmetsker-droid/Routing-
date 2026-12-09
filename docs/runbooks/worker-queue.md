# Worker / Queue Stuck Runbook

## Detection

- `/api/health/runtime` reports `worker.status=missing` or `queue.status=unavailable`. The public response intentionally omits heartbeat timestamps and queue volume.
- queue backlog or oldest queued age grows.
- optimization jobs remain `queued` or `running`.

## First Checks

1. Redis reachable; use protected metrics and operator logs for detail.
2. Worker heartbeat timestamp from operator logs or protected metrics.
3. Failed job count from protected metrics or the authenticated queue view.
4. Recent worker log errors; raw failures are never returned by public health.

## Immediate Triage

1. Restart embedded or dedicated worker path.
2. Inspect poisoned jobs.
3. Retry idempotent jobs only.

## Recovery Steps

1. Restore queue connectivity.
2. Confirm worker heartbeat resumes.
3. Drain queue backlog safely.

## Verification

- heartbeat updates
- queue counts normalize
- optimization lifecycle progresses

## Escalation Threshold

- Escalate if the queue remains stuck after one controlled restart/retry cycle.

## Restore vs Forward-Fix

- Forward-fix worker or queue path first.
- Restore only if queue persistence/data state was damaged.

## Webhook Outbox

- Domain events are staged as `PENDING` deliveries inside job/route transactions. A scheduler-enabled backend (`ENABLE_SCHEDULER=1`) drains committed rows; a scheduler-disabled local process can enqueue but will not send them.
- If the oldest `PENDING` age grows or customer writes receive `Webhook backlog is full` (500 pending deliveries per tenant), check scheduler configuration and webhook-outbox drain errors before changing data. A short-lived 30-second lease can be reclaimed after a worker crash; delivery is at least once, so receivers must deduplicate by delivery ID.
- Never manually clear lease tokens, change service-access versions, or revive pre-suspension rows to force delivery. Customer suspension and reactivation do not automatically resend old notifications. Use the authenticated replay action only after an operator reviews the exact delivery and customer state.
- Endpoint pause, retargeting, subscription edits, and signing-secret rotation now serialize with the final body send. A configuration response waits for a send that already holds the endpoint lock, but cannot retract bytes already sent. `PAUSED` currently stops automatic dispatch; an explicit replay still bypasses the active/subscription check. Do not replay to a paused endpoint without reviewing that behavior with the owner.
- Confirm recovery with fresh-connection delivery status, receiver acknowledgement, and a declining pending count. Treat local drain success as insufficient for hosted worker/restart/load acceptance.
