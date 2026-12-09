import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { load } from 'js-yaml';
import { validateLaunchGateEvidence } from './validate-launch-gate-evidence.mjs';

const now = Date.parse('2026-08-06T15:00:00.000Z');
const sha = 'a'.repeat(40);
const evidenceUrl = 'https://evidence.example.test/runs/123';
const completed = {
  passed: true,
  releaseSha: sha,
  environment: 'staging',
  operator: 'Launch Owner',
  completedAt: '2026-08-06T14:00:00.000Z',
  evidenceUrl,
};
const approved = {
  approved: true,
  approver: 'Named Approver',
  approvedAt: '2026-08-06T14:00:00.000Z',
  evidenceUrl,
};
const routeDayChecks = [
  'planPublishDispatch', 'driverExecutionAndProof', 'terminalOutcomesAndFollowUp',
  'trackingAndSuspension', 'tenantIsolationAndFreshReadback', 'outboundWebhookDelivery',
];
const staffSupportChecks = [
  'workosTargetBoundEntry', 'auditedScopedReadAndTenantDenial',
  'auditedEditAndFreshReadback', 'expiryExitAndRevocation',
];
const companyRevenueChecks = [
  'verifiedSignedOrderSource', 'liveContractedMrrArr', 'financeReconciliation',
];

function exerciseEvidence(checks) {
  return {
    ...completed,
    checks: Object.fromEntries(checks.map(name => [name, {
      passed: true, evidenceUrl: `${evidenceUrl}/${name}`,
    }])),
  };
}

const alertEvidence = {
  ...completed,
  delivery: {
    delivered: true,
    eventId: 'evt-synthetic-174',
    deliveredAt: '2026-08-06T13:50:00.000Z',
    evidenceUrl: `${evidenceUrl}/alert-delivery`,
  },
  ownerAcknowledgement: {
    acknowledged: true,
    eventId: 'evt-synthetic-174',
    method: 'manual',
    acknowledgedBy: 'Launch Owner',
    acknowledgedAt: '2026-08-06T13:55:00.000Z',
    evidenceUrl: `${evidenceUrl}/alert-owner-ack`,
  },
};

function validPayload() {
  return structuredClone({
    releaseSha: sha,
    generatedAt: '2026-08-06T14:30:00.000Z',
    stagingEvidenceUrl: evidenceUrl,
    exercises: {
      postgresRestore: completed,
      r2Recovery: completed,
      rollback: completed,
      alertAcknowledgement: alertEvidence,
      incident: completed,
      stripeBilling: completed,
      postmarkDeliveryBounce: completed,
      staffWorkspaceSupport: exerciseEvidence(staffSupportChecks),
      companyRevenueOverview: exerciseEvidence(companyRevenueChecks),
      routeDay: exerciseEvidence(routeDayChecks),
    },
    approvals: {
      repositorySecurity: { ...approved, releaseSha: sha },
      privacyRetention: approved,
      subprocessors: approved,
      pilotAgreement: approved,
      launchOwner: { ...approved, approver: 'Launch Owner' },
    },
  });
}

test('accepts complete, recent evidence for the exact release SHA', () => {
  assert.deepEqual(validateLaunchGateEvidence(validPayload(), sha, now), []);
});

test('requires an actual owner acknowledgement rather than an automated receiver confirmation', () => {
  const payload = validPayload();
  payload.exercises.alertAcknowledgement = { ...completed, delivery: alertEvidence.delivery };
  assert.match(validateLaunchGateEvidence(payload, sha, now).join('\n'), /alertAcknowledgement\.ownerAcknowledgement is missing/);

  const alert = payload.exercises.alertAcknowledgement;
  alert.ownerAcknowledgement = {
    ...alertEvidence.ownerAcknowledgement,
    method: 'automated',
    acknowledgedBy: 'trovan-launch-smoke',
  };
  payload.approvals.launchOwner.approver = 'trovan-launch-smoke';
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /ownerAcknowledgement\.method must be manual/);
  assert.match(issues, /ownerAcknowledgement\.acknowledgedBy must match the named launch owner/);
  alert.ownerAcknowledgement.method = 'manual';
  assert.match(validateLaunchGateEvidence(payload, sha, now).join('\n'),
    /ownerAcknowledgement\.acknowledgedBy must match the named launch owner/);
});

test('requires the named owner, the same event, ordered timestamps and safe references', () => {
  const payload = validPayload();
  const { delivery, ownerAcknowledgement: ack } = payload.exercises.alertAcknowledgement;
  delivery.evidenceUrl = 'https://private-fixture-secret@evidence.example.test/delivered';
  delivery.delivered = false;
  ack.eventId = 'evt-different';
  ack.acknowledged = false;
  ack.acknowledgedAt = '2026-08-06T13:49:00.000Z';
  ack.acknowledgedBy = 'Other Operator';
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /delivery\.evidenceUrl needs a non-local HTTPS evidence URL/);
  assert.match(issues, /delivery\.delivered must be true/);
  assert.match(issues, /ownerAcknowledgement\.acknowledged must be true/);
  assert.match(issues, /ownerAcknowledgement\.eventId must match the delivered alert/);
  assert.match(issues, /ownerAcknowledgement\.acknowledgedAt must be between delivery and exercise completion/);
  assert.match(issues, /ownerAcknowledgement\.acknowledgedBy must match the named launch owner/);
  assert.doesNotMatch(issues, /private-fixture-secret|Other Operator|evt-different/);
});

test('a passing provider smoke cannot stand in for explicit staging outbound webhook delivery evidence', () => {
  const payload = validPayload();
  const checks = payload.exercises.routeDay.checks;
  delete checks.outboundWebhookDelivery;
  assert.deepEqual(validateLaunchGateEvidence(payload, sha, now), [
    'exercises.routeDay.checks.outboundWebhookDelivery is missing',
  ]);

  checks.outboundWebhookDelivery = { passed: false, evidenceUrl: 'http://127.0.0.1/not-hosted' };
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /outboundWebhookDelivery must be explicitly passed/);
  assert.match(issues, /outboundWebhookDelivery needs a non-local HTTPS evidence URL/);
});

test('rejects stale, local, incomplete, or mismatched evidence', () => {
  const payload = validPayload();
  payload.releaseSha = 'b'.repeat(40);
  payload.generatedAt = '2026-01-01T00:00:00.000Z';
  payload.stagingEvidenceUrl = 'http://127.0.0.1/evidence';
  delete payload.exercises.rollback;
  payload.approvals.launchOwner.approved = false;
  assert.ok(validateLaunchGateEvidence(payload, sha, now).length >= 5);
});

test('paid-pilot promotion requires hosted full staff workspace and live company revenue proof', () => {
  const payload = validPayload();
  delete payload.exercises.staffWorkspaceSupport;
  delete payload.exercises.companyRevenueOverview;
  const issues = validateLaunchGateEvidence(payload, sha, now);
  assert.ok(issues.some((issue) => issue.includes('exercises.staffWorkspaceSupport is missing')));
  assert.ok(issues.some((issue) => issue.includes('exercises.companyRevenueOverview is missing')));
});

test('a passing summary cannot substitute for staff support and contracted revenue checkpoints', () => {
  const payload = validPayload();
  payload.exercises.staffWorkspaceSupport = { ...completed };
  payload.exercises.companyRevenueOverview = { ...completed };
  const issues = validateLaunchGateEvidence(payload, sha, now);
  for (const [exercise, checks] of [
    ['staffWorkspaceSupport', staffSupportChecks], ['companyRevenueOverview', companyRevenueChecks],
  ]) {
    for (const check of checks) {
      assert.ok(issues.includes(`exercises.${exercise}.checks.${check} is missing`), check);
    }
  }
  assert.equal(issues.length, staffSupportChecks.length + companyRevenueChecks.length);
});

test('staff and revenue checks require explicit passes and private-safe evidence references', () => {
  const payload = validPayload();
  payload.exercises.staffWorkspaceSupport.releaseSha = 'b'.repeat(40);
  payload.exercises.staffWorkspaceSupport.checks.auditedEditAndFreshReadback = {
    passed: false,
    evidenceUrl: 'https://private-fixture-credential@evidence.example.test/support',
  };
  payload.exercises.companyRevenueOverview.checks.liveContractedMrrArr = {
    passed: true,
    evidenceUrl: 'https://127.0.0.1/finance',
  };
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /staffWorkspaceSupport\.releaseSha/);
  assert.match(issues, /auditedEditAndFreshReadback must be explicitly passed/);
  assert.match(issues, /auditedEditAndFreshReadback needs a non-local HTTPS evidence URL/);
  assert.match(issues, /liveContractedMrrArr needs a non-local HTTPS evidence URL/);
  assert.doesNotMatch(issues, /private-fixture-credential/);
});

test('does not reuse an exercise from another release or a different environment', () => {
  const payload = validPayload();
  payload.exercises.postgresRestore = { ...completed, releaseSha: 'b'.repeat(40) };
  payload.exercises.r2Recovery = { ...completed, environment: 'local' };
  payload.exercises.stripeBilling = { ...completed };
  delete payload.exercises.stripeBilling.releaseSha;
  payload.approvals.repositorySecurity.releaseSha = 'c'.repeat(40);
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /exercises\.postgresRestore\.releaseSha/);
  assert.match(issues, /exercises\.r2Recovery\.environment/);
  assert.match(issues, /exercises\.stripeBilling\.releaseSha/);
  assert.match(issues, /approvals\.repositorySecurity\.releaseSha/);
});

test('approval does not stand in for a passed exercise, or vice versa', () => {
  const payload = validPayload();
  payload.exercises.incident = { ...completed, approved: true, passed: false };
  payload.exercises.rollback = { ...completed, operator: 42 };
  payload.approvals.launchOwner = { ...approved, passed: true, approved: false };
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /exercises\.incident must be explicitly passed/);
  assert.match(issues, /exercises\.rollback\.operator/);
  assert.match(issues, /approvals\.launchOwner must be explicitly approved/);
});

test('rejects records from after manifest creation and credential-bearing evidence references without echoing them', () => {
  const payload = validPayload();
  payload.exercises.alertAcknowledgement = { ...completed, completedAt: '2026-08-06T14:45:00.000Z' };
  payload.approvals.privacyRetention = { ...approved, approvedAt: '2026-08-06T14:45:00.000Z' };
  payload.approvals.subprocessors = { ...approved, evidenceUrl: 'https://secret-fixture@evidence.example.test/' };
  payload.stagingEvidenceUrl = 'https://[::1]/fixture';
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /exercises\.alertAcknowledgement\.completedAt.*generatedAt/);
  assert.match(issues, /approvals\.privacyRetention\.approvedAt.*generatedAt/);
  assert.match(issues, /approvals\.subprocessors.*HTTPS evidence/);
  assert.match(issues, /stagingEvidenceUrl.*HTTPS/);
  assert.doesNotMatch(issues, /secret-fixture/);
});

test('provider smoke, general readiness approval or direct R2 access cannot replace the route-day rehearsal', () => {
  const missing = validPayload();
  delete missing.exercises.routeDay;
  assert.match(validateLaunchGateEvidence(missing, sha, now).join('\n'), /exercises\.routeDay is missing/);
  const incomplete = validPayload();
  incomplete.exercises.routeDay = { ...completed, passed: false, approved: true, releaseSha: sha, environment: 'staging' };
  const issues = validateLaunchGateEvidence(incomplete, sha, now).join('\n');
  assert.match(issues, /exercises\.routeDay must be explicitly passed/);
  for (const name of routeDayChecks) assert.ok(issues.includes(`exercises.routeDay.checks.${name}`));
});

test('requires a recent hosted same-SHA rehearsal and private-safe evidence for each passed checkpoint', () => {
  const payload = validPayload();
  const day = payload.exercises.routeDay;
  day.environment = 'production';
  day.releaseSha = 'c'.repeat(40);
  day.completedAt = '2026-08-06T14:45:00.000Z';
  day.checks.driverExecutionAndProof = { passed: false, evidenceUrl: 'https://[::1]/local-only' };
  day.checks.trackingAndSuspension.evidenceUrl = 'https://private-fixture-credential@evidence.example.test/protected';
  delete day.checks.terminalOutcomesAndFollowUp;
  const issues = validateLaunchGateEvidence(payload, sha, now).join('\n');
  assert.match(issues, /routeDay\.releaseSha/);
  assert.match(issues, /routeDay\.environment/);
  assert.match(issues, /routeDay\.completedAt.*generatedAt/);
  assert.match(issues, /routeDay\.checks\.driverExecutionAndProof.*explicitly passed/);
  assert.match(issues, /routeDay\.checks\.driverExecutionAndProof.*HTTPS evidence/);
  assert.match(issues, /routeDay\.checks\.trackingAndSuspension.*HTTPS evidence/);
  assert.match(issues, /routeDay\.checks\.terminalOutcomesAndFollowUp is missing/);
  assert.doesNotMatch(issues, /private-fixture-credential/);
});

test('the published checklist contains every checkpoint and cannot assert success out of the box', () => {
  const template = JSON.parse(readFileSync(
    new URL('../docs/launch/launch-gate-evidence.example.json', import.meta.url), 'utf8',
  ));
  const day = template.exercises.routeDay;
  assert.equal(template.exercises.alertAcknowledgement.delivery.delivered, false);
  assert.equal(template.exercises.alertAcknowledgement.ownerAcknowledgement.acknowledged, false);
  assert.equal(day.passed, false);
  for (const entry of Object.values(template.exercises)) {
    assert.equal(entry.passed, false);
    assert.equal(entry.environment, 'staging');
    assert.match(entry.releaseSha, /^0{40}$/);
  }
  for (const entry of Object.values(template.approvals)) assert.equal(entry.approved, false);
  assert.deepEqual(Object.keys(day.checks), routeDayChecks);
  for (const check of Object.values(day.checks)) assert.equal(check.passed, false);
  for (const [exercise, checks] of [
    ['staffWorkspaceSupport', staffSupportChecks], ['companyRevenueOverview', companyRevenueChecks],
  ]) {
    assert.deepEqual(Object.keys(template.exercises[exercise].checks), checks);
    for (const check of Object.values(template.exercises[exercise].checks)) assert.equal(check.passed, false);
  }
});

const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const releaseSteps = workflow.jobs.promote.steps;
const gate = releaseSteps.find((step) => step.name === 'Require current operations and approval evidence');
const upload = releaseSteps.find((step) => step.name === 'Upload release evidence');
const validator = fileURLToPath(new URL('./validate-launch-gate-evidence.mjs', import.meta.url));
const privateMarker = 'synthetic-private-evidence-do-not-publish';
const verifiedRunUrl = 'https://github.com/example/repo/actions/runs/456/attempts/1';

function currentManifest() {
  const payload = validPayload();
  const timestamp = new Date().toISOString();
  payload.generatedAt = timestamp;
  payload.stagingEvidenceUrl = verifiedRunUrl;
  for (const value of Object.values(payload.exercises)) {
    value.operator = privateMarker;
    value.completedAt = timestamp;
  }
  for (const value of Object.values(payload.approvals)) {
    value.approver = privateMarker;
    value.approvedAt = timestamp;
  }
  const alert = payload.exercises.alertAcknowledgement;
  alert.delivery.deliveredAt = timestamp;
  alert.delivery.evidenceUrl = `https://evidence.example.test/${privateMarker}`;
  alert.ownerAcknowledgement.acknowledgedAt = timestamp;
  alert.ownerAcknowledgement.acknowledgedBy = privateMarker;
  alert.ownerAcknowledgement.evidenceUrl = `https://evidence.example.test/${privateMarker}`;
  for (const name of ['routeDay', 'staffWorkspaceSupport', 'companyRevenueOverview']) {
    for (const value of Object.values(payload.exercises[name].checks)) {
      value.evidenceUrl = `https://evidence.example.test/${privateMarker}`;
    }
  }
  return payload;
}

test('released artifacts allow only reviewed filenames, never the private input', () => {
  assert.equal(gate.if, "inputs.target == 'production'");
  assert.equal(gate.env.LAUNCH_GATE_EVIDENCE_JSON, '${{ secrets.LAUNCH_GATE_EVIDENCE_JSON }}');
  assert.ok(releaseSteps.indexOf(gate) < releaseSteps.findIndex((step) => step.name === 'Capture current provider versions'));
  assert.deepEqual(upload.with.path.trim().split('\n'), [
    'release-evidence/release-sha.txt',
    'release-evidence/static-assets.json',
    'release-evidence/cloudflare-after.json',
    'release-evidence/cloudflare-staff-after.json',
    'release-evidence/render-backend-after.json',
    'release-evidence/render-routing-after.json',
    'release-evidence/launch-gate-validation.json',
    'release-evidence/staging-smoke-receipt.json',
  ]);
});

test('production step saves only a passing receipt and leaves invalid inputs unwritten', () => {
  for (const variant of ['valid', 'malformed', 'missing gate', 'provider-only route', 'missing outbound delivery',
    'staff-sign-in-only', 'stripe-smoke-only', 'monitoring-smoke-only',
    'previous SHA', 'wrong staged run', 'missing verified output']) {
    const root = mkdtempSync(join(tmpdir(), 'trovan-launch-evidence-test-'));
    try {
      mkdirSync(join(root, 'scripts'));
      cpSync(validator, join(root, 'scripts', 'validate-launch-gate-evidence.mjs'));
      const manifest = currentManifest();
      if (variant === 'missing gate') delete manifest.exercises.rollback;
      if (variant === 'provider-only route') delete manifest.exercises.routeDay;
      if (variant === 'missing outbound delivery') delete manifest.exercises.routeDay.checks.outboundWebhookDelivery;
      if (variant === 'staff-sign-in-only') delete manifest.exercises.staffWorkspaceSupport.checks.auditedEditAndFreshReadback;
      if (variant === 'stripe-smoke-only') delete manifest.exercises.companyRevenueOverview.checks.liveContractedMrrArr;
      if (variant === 'monitoring-smoke-only') delete manifest.exercises.alertAcknowledgement.ownerAcknowledgement;
      if (variant === 'previous SHA') manifest.exercises.rollback.releaseSha = 'b'.repeat(40);
      if (variant === 'wrong staged run') manifest.stagingEvidenceUrl = `https://evidence.example.test/${privateMarker}`;
      const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', gate.run], {
        cwd: root, encoding: 'utf8',
        env: {
          PATH: process.env.PATH, RELEASE_SHA: sha,
          VERIFIED_STAGING_RUN_URL: variant === 'missing verified output' ? '' : verifiedRunUrl,
          LAUNCH_GATE_EVIDENCE_JSON: variant === 'malformed'
            ? `{ ${privateMarker}` : JSON.stringify(manifest),
        },
      });
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(privateMarker));
      if (variant === 'valid') {
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(readdirSync(join(root, 'release-evidence')), ['launch-gate-validation.json']);
        const receipt = readFileSync(join(root, 'release-evidence', 'launch-gate-validation.json'), 'utf8');
        assert.doesNotMatch(receipt, new RegExp(privateMarker));
        assert.deepEqual(JSON.parse(receipt), { ok: true, releaseSha: sha, issues: [] });
      } else {
        assert.notEqual(result.status, 0);
        assert.equal(readdirSync(root).includes('release-evidence'), false);
        assert.match(result.stderr, {
          malformed: /valid JSON/,
          'missing gate': /exercises\.rollback is missing/,
          'provider-only route': /exercises\.routeDay is missing/,
          'missing outbound delivery': /exercises\.routeDay\.checks\.outboundWebhookDelivery is missing/,
          'staff-sign-in-only': /exercises\.staffWorkspaceSupport\.checks\.auditedEditAndFreshReadback is missing/,
          'stripe-smoke-only': /exercises\.companyRevenueOverview\.checks\.liveContractedMrrArr is missing/,
          'monitoring-smoke-only': /exercises\.alertAcknowledgement\.ownerAcknowledgement is missing/,
          'previous SHA': /exercises\.rollback\.releaseSha/,
          'wrong staged run': /verified staging workflow attempt/,
          'missing verified output': /verified staging workflow attempt/,
        }[variant]);
      }
    } finally {
      rmSync(root, { recursive: true });
    }
  }
});

test('asset checks create their report folder independently of the production-only approval gate', () => {
  const asset = releaseSteps.find((step) => step.name === 'Prove deployed HTML and frontend assets match the exact build');
  assert.equal(asset.if, undefined);
  const mkdir = asset.run.indexOf('mkdir -p release-evidence');
  assert.ok(mkdir >= 0 && asset.run.indexOf('release:verify-static-assets') > mkdir);
});
