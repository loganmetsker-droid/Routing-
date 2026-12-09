# Degraded Service Runbook

## Detection

- `/api/health/runtime` reports degraded queue/worker status without exposing internal topology or raw failures. Use `/api/health/readiness` for dependency status and operator logs/protected metrics for detail.
- Optimization jobs remain queued or running too long.
- External routing provider becomes unavailable.
- Driver telemetry returns `RATE_LIMITED` or `ADMISSION_UNAVAILABLE`, or fresh vehicle positions stop advancing.

## First Checks

1. Queue mode and worker heartbeat.
2. Oldest queued job age.
3. Routing/optimization dependency reachability.
4. Redis connectivity from the backend and the telemetry admission error rate. Distinguish normal per-driver throttling from a shared Redis outage.

## Immediate Triage

1. Mark routing/optimization features degraded in operator communication.
2. Keep manual route/dispatch flows available where possible.
3. Restart worker if heartbeat is stale.

## Recovery Steps

1. Restore Redis or worker reachability.
2. Retry failed/stuck jobs idempotently.
3. Confirm optimization status transitions resume.
4. If Redis was unavailable, confirm a fresh authorized driver fix persists once and appears in tracking. Do not invent or replay missing positions server-side; a client must retry its buffered fixes.

## Verification

- queue backlog declines
- worker heartbeat updates
- new optimization jobs transition normally

## Escalation Threshold

- Escalate if degraded mode blocks dispatch operations for more than 15 minutes.

## Restore vs Forward-Fix

- Forward-fix provider and queue issues first.
- Restore only if data/state was damaged.
