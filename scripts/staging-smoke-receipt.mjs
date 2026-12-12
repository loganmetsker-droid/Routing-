import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_REPORT_AGE_MS = 30 * 60 * 1000;

export const requiredReceiptChecks = Object.freeze([
  'frontend:no-preview-mode-markers',
  'backend:/api/health/readiness',
  'security:metrics-rejects-missing-token',
  'security:metrics-accepts-token',
  'auth:staging-fixture-boundary',
  'auth:expired-session-denied',
  'driver:identity',
  'tenancy:cross-organization-list-denied',
  'tenancy:cross-organization-revoke-denied',
  'api-keys:revoked-key-rejected',
  'socket:dispatch:fleet-session',
  'socket:dispatch:driver-denied',
  'socket:dispatch:no-app-session',
  'socket:tracking:fleet-session',
  'socket:tracking:driver-denied',
  'socket:tracking:no-app-session',
  'lead-intake:website-bridge-ready',
  'lead-intake:website-inbox-verified',
  'lead-intake:duplicate-public-receipt-contract',
  'lead-intake:durable-readback',
  'lead-intake:close-smoke-record-readback-proof',
  'lead-intake:postmark-delivered',
  'postmark:bounce-webhook-persisted',
  'monitoring:external-delivery-readback',
  'monitoring:automated-receiver-acknowledgement-correlation',
  'routing-service:road-matrix-readiness',
  'routing-service:production-provenance',
  'storage:r2-byte-roundtrip',
  'billing:stripe-assisted-pilot-lifecycle',
]);

export function createStagingSmokeReceipt(report, {
  releaseSha, target, mode, runId, runAttempt, now = Date.now(),
} = {}) {
  if (typeof releaseSha !== 'string' || !/^[a-f0-9]{40}$/.test(releaseSha) ||
      target !== 'staging' || !['verify-running', 'deploy-and-verify'].includes(mode) ||
      typeof runId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(runId) || runAttempt !== '1') {
    throw new Error('A fresh exact-SHA staging workflow context is required');
  }
  const completed = typeof report?.generatedAt === 'string' ? Date.parse(report.generatedAt) : NaN;
  if (report?.ok !== true || report.partialMode !== false || report.requireProviderChecks !== true ||
      !Array.isArray(report.checks) || !Number.isFinite(completed) ||
      completed > now || now - completed > MAX_REPORT_AGE_MS) {
    throw new Error('A current successful strict staging smoke report is required');
  }
  const counts = new Map();
  let incomplete = false;
  for (const check of report.checks) {
    if (typeof check?.name !== 'string' || check.status !== 'pass') incomplete = true;
    else counts.set(check.name, (counts.get(check.name) ?? 0) + 1);
  }
  // Only source-controlled names are ever emitted, even on invalid input.
  const missing = requiredReceiptChecks.filter(name => counts.get(name) !== 1);
  if (missing.length) throw new Error(`Missing passed staging smoke checkpoints: ${missing.join(', ')}`);
  if (incomplete) throw new Error('Strict staging smoke contains a failed or skipped check');
  return {
    version: 1, releaseSha, environment: 'staging', mode, runId, runAttempt: 1,
    completedAt: new Date(completed).toISOString(),
    passed: [...requiredReceiptChecks],
  };
}

function readReport(file) {
  const info = statSync(file);
  if (!info.isFile() || info.size > MAX_REPORT_BYTES) throw new Error();
  return JSON.parse(readFileSync(file, 'utf8'));
}

function printConsoleSummary(file, commandStatus) {
  let summary;
  try {
    const report = readReport(file);
    if (!Array.isArray(report?.checks) || !report.checks.length || typeof report.ok !== 'boolean' ||
        report.partialMode !== false || report.requireProviderChecks !== true) throw new Error();
    const failed = report.checks.filter(check => check?.status !== 'pass' && check?.status !== 'skip');
    const skipped = report.checks.filter(check => check?.status === 'skip');
    const nonpassing = new Set([...failed, ...skipped].map(check => check?.name));
    summary = {
      ok: commandStatus === '0' && report.ok && !failed.length && !skipped.length,
      passedCount: report.checks.length - failed.length - skipped.length,
      failedCount: failed.length,
      skippedCount: skipped.length,
      knownNonpassingChecks: requiredReceiptChecks.filter(name => nonpassing.has(name)),
    };
  } catch {
    console.error('No completed strict staging report. Check preflight, fixture identities, or runner errors in the protected environment.');
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { env } = process;
  if (process.argv[2] === '--console-summary') {
    printConsoleSummary(process.argv[3], process.argv[4]);
  } else {
    let report;
    try {
      report = readReport(process.argv[2]);
    } catch {
      console.error('Could not read the bounded strict staging smoke report');
      process.exitCode = 1;
    }
    if (!process.exitCode) {
      try {
        const receipt = createStagingSmokeReceipt(report, {
          releaseSha: env.RELEASE_SHA, target: env.RELEASE_TARGET, mode: env.STAGING_MODE,
          runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT,
        });
        console.log(JSON.stringify(receipt, null, 2));
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    }
  }
}
