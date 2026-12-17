import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const ALERT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_EVIDENCE_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

const exerciseNames = [
  'postgresRestore',
  'r2Recovery',
  'rollback',
  'incident',
  'stripeBilling',
  'postmarkDeliveryBounce',
];

const approvalNames = [
  'repositorySecurity',
  'privacyRetention',
  'subprocessors',
  'pilotAgreement',
  'launchOwner',
];

const routeDayCheckNames = [
  'planPublishDispatch',
  'driverExecutionAndProof',
  'terminalOutcomesAndFollowUp',
  'trackingAndSuspension',
  'tenantIsolationAndFreshReadback',
  'outboundWebhookDelivery',
];
const staffSupportCheckNames = [
  'workosTargetBoundEntry',
  'auditedScopedReadAndTenantDenial',
  'auditedEditAndFreshReadback',
  'expiryExitAndRevocation',
];
const companyRevenueCheckNames = [
  'verifiedSignedOrderSource',
  'liveContractedMrrArr',
  'financeReconciliation',
];

function validEvidenceUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, '');
    return url.protocol === 'https:' && !url.username && !url.password &&
      hostname.includes('.') && isIP(hostname) === 0 &&
      !hostname.endsWith('.localhost') && !hostname.endsWith('.local');
  } catch {
    return false;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseTimestamp = (value) => typeof value === 'string' ? Date.parse(value) : NaN;

function validateRecord(prefix, record, { approval, bindSha, expectedSha, generatedAt, now }, issues) {
  if (!isRecord(record)) {
    issues.push(`${prefix} is missing`);
    return false;
  }
  const outcome = approval ? 'approved' : 'passed';
  const actor = approval ? 'approver' : 'operator';
  const date = approval ? 'approvedAt' : 'completedAt';
  if (record[outcome] !== true) issues.push(`${prefix} must be explicitly ${outcome}`);
  if ((!approval || bindSha) && record.releaseSha !== expectedSha) {
    issues.push(`${prefix}.releaseSha must match the promoted SHA`);
  }
  if (!approval && record.environment !== 'staging') issues.push(`${prefix}.environment must be staging`);
  if (typeof record[actor] !== 'string' || !record[actor].trim()) {
    issues.push(`${prefix}.${actor} must name the responsible person`);
  }
  const timestamp = parseTimestamp(record[date]);
  if (!Number.isFinite(timestamp) || timestamp > now || now - timestamp > MAX_EVIDENCE_AGE_MS ||
      !Number.isFinite(generatedAt) || timestamp > generatedAt) {
    issues.push(`${prefix}.${date} must be recent and no later than generatedAt`);
  }
  if (!validEvidenceUrl(record.evidenceUrl)) {
    issues.push(`${prefix} needs a non-local HTTPS evidence URL without credentials`);
  }
  return true;
}

function validateExerciseChecks(name, record, checkNames, context, issues) {
  if (!validateRecord(name, record, context, issues)) return;

  for (const checkName of checkNames) {
    const check = record.checks?.[checkName];
    const prefix = `${name}.checks.${checkName}`;
    if (!isRecord(check)) {
      issues.push(`${prefix} is missing`);
      continue;
    }
    if (check.passed !== true) issues.push(`${prefix} must be explicitly passed`);
    if (!validEvidenceUrl(check.evidenceUrl)) {
      issues.push(`${prefix} needs a non-local HTTPS evidence URL without credentials`);
    }
  }
}

function validateAlertAcknowledgement(record, launchOwner, context, issues) {
  const prefix = 'exercises.alertAcknowledgement';
  if (!validateRecord(prefix, record, context, issues)) return;
  const { delivery, ownerAcknowledgement: ack } = record;
  const deliveredAt = parseTimestamp(delivery?.deliveredAt);
  const completedAt = parseTimestamp(record.completedAt);
  if (!isRecord(delivery)) {
    issues.push(`${prefix}.delivery is missing`);
  } else {
    if (delivery.delivered !== true) issues.push(`${prefix}.delivery.delivered must be true`);
    if (typeof delivery.eventId !== 'string' || !ALERT_ID_PATTERN.test(delivery.eventId)) {
      issues.push(`${prefix}.delivery.eventId must be a bounded opaque alert ID`);
    }
    if (!Number.isFinite(deliveredAt) || !Number.isFinite(completedAt) ||
        deliveredAt > completedAt || context.now - deliveredAt > MAX_EVIDENCE_AGE_MS) {
      issues.push(`${prefix}.delivery.deliveredAt must be recent and no later than exercise completion`);
    }
    if (!validEvidenceUrl(delivery.evidenceUrl)) {
      issues.push(`${prefix}.delivery.evidenceUrl needs a non-local HTTPS evidence URL without credentials`);
    }
  }
  const ackPrefix = `${prefix}.ownerAcknowledgement`;
  if (!isRecord(ack)) {
    issues.push(`${ackPrefix} is missing`);
    return;
  }
  if (ack.acknowledged !== true) issues.push(`${ackPrefix}.acknowledged must be true`);
  if (ack.method !== 'manual') issues.push(`${ackPrefix}.method must be manual`);
  if (typeof ack.eventId !== 'string' || !ALERT_ID_PATTERN.test(ack.eventId) || ack.eventId !== delivery?.eventId) {
    issues.push(`${ackPrefix}.eventId must match the delivered alert`);
  }
  const actor = typeof ack.acknowledgedBy === 'string' ? ack.acknowledgedBy.trim() : '';
  const owner = typeof launchOwner?.approver === 'string' ? launchOwner.approver.trim() : '';
  if (!actor || actor.toLowerCase() === 'trovan-launch-smoke' || actor !== owner) {
    issues.push(`${ackPrefix}.acknowledgedBy must match the named launch owner`);
  }
  const acknowledgedAt = parseTimestamp(ack.acknowledgedAt);
  if (!Number.isFinite(deliveredAt) || !Number.isFinite(completedAt) ||
      !Number.isFinite(acknowledgedAt) || acknowledgedAt < deliveredAt || acknowledgedAt > completedAt) {
    issues.push(`${ackPrefix}.acknowledgedAt must be between delivery and exercise completion`);
  }
  if (!validEvidenceUrl(ack.evidenceUrl)) {
    issues.push(`${ackPrefix}.evidenceUrl needs a non-local HTTPS evidence URL without credentials`);
  }
}

export function validateLaunchGateEvidence(payload, expectedSha, now = Date.now()) {
  const issues = [];
  if (!isRecord(payload)) {
    return ['launch evidence must be a JSON object'];
  }
  if (!SHA_PATTERN.test(expectedSha)) {
    issues.push('expected release SHA must be a full lowercase commit SHA');
  }
  if (payload.releaseSha !== expectedSha) {
    issues.push('launch evidence releaseSha does not match the promoted SHA');
  }
  const generatedAt = parseTimestamp(payload.generatedAt);
  if (!Number.isFinite(generatedAt)) {
    issues.push('generatedAt must be a valid timestamp');
  } else if (generatedAt > now || now - generatedAt > MAX_EVIDENCE_AGE_MS) {
    issues.push('launch evidence must be generated within the last 30 days');
  }
  if (!validEvidenceUrl(payload.stagingEvidenceUrl)) {
    issues.push('stagingEvidenceUrl must be a non-local HTTPS URL without credentials');
  }

  const context = { expectedSha, generatedAt, now };
  for (const name of exerciseNames) {
    validateRecord(`exercises.${name}`, payload.exercises?.[name], context, issues);
  }
  validateAlertAcknowledgement(payload.exercises?.alertAcknowledgement, payload.approvals?.launchOwner, context, issues);
  validateExerciseChecks('exercises.staffWorkspaceSupport',
    payload.exercises?.staffWorkspaceSupport, staffSupportCheckNames, context, issues);
  validateExerciseChecks('exercises.companyRevenueOverview',
    payload.exercises?.companyRevenueOverview, companyRevenueCheckNames, context, issues);
  validateExerciseChecks('exercises.routeDay',
    payload.exercises?.routeDay, routeDayCheckNames, context, issues);
  for (const name of approvalNames) {
    validateRecord(`approvals.${name}`, payload.approvals?.[name], {
      ...context, approval: true, bindSha: name === 'repositorySecurity',
    }, issues);
  }
  return issues;
}

function main() {
  const evidencePath = process.argv[2] || process.env.LAUNCH_GATE_EVIDENCE_PATH;
  const expectedSha = process.argv[3] || process.env.RELEASE_SHA || '';
  if (!evidencePath) {
    console.error('A launch evidence file path or --stdin is required');
    process.exitCode = 1;
    return;
  }
  let payload;
  try {
    payload = JSON.parse(readFileSync(evidencePath === '--stdin' ? 0 : evidencePath, 'utf8'));
  } catch {
    // Node's JSON errors may contain a portion of the original private input.
    console.error('Could not read valid JSON launch evidence');
    process.exitCode = 1;
    return;
  }
  let issues;
  try {
    issues = validateLaunchGateEvidence(payload, expectedSha);
  } catch {
    console.error('Launch evidence has unreadable fields');
    process.exitCode = 1;
    return;
  }
  if (issues.length) {
    console.error(JSON.stringify({ ok: false, issues }, null, 2));
    process.exitCode = 1;
    return;
  }
  // The only successful output is safe to retain in a repository artifact.
  console.log(JSON.stringify({ ok: true, releaseSha: expectedSha, issues: [] }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
