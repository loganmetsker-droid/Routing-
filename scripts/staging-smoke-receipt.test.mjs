import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { load } from 'js-yaml';
import { createStagingSmokeReceipt, requiredReceiptChecks } from './staging-smoke-receipt.mjs';

const stepName = 'Create redacted staging smoke receipt';
const privateMarker = 'synthetic-private-response-never-upload';
const headSha = 'c'.repeat(40);
const now = Date.parse('2026-11-22T12:00:00.000Z');
const context = { releaseSha: headSha, target: 'staging', mode: 'verify-running', runId: '42', runAttempt: '1', now };
const makeReport = (generatedAt = new Date(now).toISOString()) => ({
  ok: true, partialMode: false, requireProviderChecks: true, generatedAt,
  artifactDir: privateMarker,
  checks: requiredReceiptChecks.map(name => ({
    name, status: 'pass', httpStatus: 200, url: `https://fixture.invalid/${privateMarker}`,
    providerResponse: { token: privateMarker, customer: privateMarker },
  })),
});

test('receipt keeps only known check names and exact staging identity, never provider details', () => {
  const report = makeReport();
  report.checks.push({ name: privateMarker, status: 'pass', credential: privateMarker });
  const receipt = createStagingSmokeReceipt(report, context);
  assert.deepEqual(Object.keys(receipt).sort(), [
    'completedAt', 'environment', 'mode', 'passed', 'releaseSha', 'runAttempt', 'runId', 'version',
  ]);
  assert.equal(receipt.releaseSha, headSha);
  assert.equal(receipt.environment, 'staging');
  assert.equal(receipt.runId, '42');
  assert.equal(receipt.runAttempt, 1);
  assert.ok(receipt.passed.includes('lead-intake:postmark-delivered'));
  assert.ok(receipt.passed.includes('routing-service:production-provenance'));
  assert.ok(receipt.passed.includes('storage:r2-byte-roundtrip'));
  assert.ok(receipt.passed.includes('billing:stripe-assisted-pilot-lifecycle'));
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(privateMarker));
});

test('missing, duplicated, skipped and numeric verdicts cannot certify a strict gate', () => {
  for (const change of [
    report => { report.checks.pop(); },
    report => { report.checks.push(report.checks[0]); },
    report => { report.checks[0].status = 'skip'; },
    report => { report.checks[0].status = 200; },
    report => { report.checks.push({ name: privateMarker, status: 'fail' }); },
  ]) {
    const report = makeReport();
    change(report);
    assert.throws(() => createStagingSmokeReceipt(report, context), error =>
      /Missing passed staging smoke checkpoints|failed or skipped/.test(error.message) &&
      !error.message.includes(privateMarker));
  }
});

test('rejects stale or partial smoke and release contexts other than first-attempt staging verification', () => {
  for (const report of [
    makeReport('2026-11-22T11:00:00.000Z'), makeReport('2026-11-22T12:01:00.000Z'),
    { ...makeReport(), partialMode: true }, { ...makeReport(), requireProviderChecks: false },
  ]) assert.throws(() => createStagingSmokeReceipt(report, context), /current successful strict/);
  for (const other of [
    { releaseSha: 'main' }, { target: 'production' }, { mode: 'activate' },
    { runAttempt: '2' }, { runId: privateMarker },
  ]) assert.throws(() => createStagingSmokeReceipt(makeReport(), { ...context, ...other }), /exact-SHA staging/);
});

test('the exact workflow shell retains only the projected receipt and fails without writing on incomplete smoke', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.promote.steps;
  const step = steps.find(candidate => candidate.name === stepName);
  const upload = steps.find(candidate => candidate.name === 'Upload release evidence');
  const smoke = steps.find(candidate => candidate.name === 'Run strict staging smoke');
  assert.equal(step.if, smoke.if);
  assert.ok(steps.indexOf(smoke) < steps.indexOf(step) && steps.indexOf(step) < steps.indexOf(upload));
  assert.ok(upload.with.path.trim().split('\n').includes('release-evidence/staging-smoke-receipt.json'));
  assert.doesNotMatch(upload.with.path, /staging-smoke-results\.json|\.tmp\/launch-audit/);

  for (const valid of [true, false]) {
    const work = mkdtempSync(join(tmpdir(), 'trovan-staging-receipt-'));
    try {
      mkdirSync(join(work, 'scripts'));
      cpSync(new URL('./staging-smoke-receipt.mjs', import.meta.url), join(work, 'scripts/staging-smoke-receipt.mjs'));
      const dir = join(work, 'trovan-strict-staging-smoke');
      mkdirSync(dir, { recursive: true });
      const report = makeReport(new Date().toISOString());
      if (!valid) report.checks.pop();
      writeFileSync(join(dir, 'staging-smoke-results.json'), JSON.stringify(report));
      const result = spawnSync('/bin/bash', ['-eu', '-o', 'pipefail', '-c', step.run], {
        cwd: work, encoding: 'utf8', env: {
          PATH: process.env.PATH, RUNNER_TEMP: work, RELEASE_SHA: headSha, RELEASE_TARGET: 'staging',
          STAGING_MODE: 'verify-running', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1',
        },
      });
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(privateMarker));
      const receipt = join(work, 'release-evidence/staging-smoke-receipt.json');
      if (valid) {
        assert.equal(result.status, 0, result.stderr);
        const contents = readFileSync(receipt, 'utf8');
        assert.doesNotMatch(contents, new RegExp(privateMarker));
        assert.equal(JSON.parse(contents).releaseSha, headSha);
      } else {
        assert.notEqual(result.status, 0);
        assert.equal(existsSync(receipt), false);
      }
    } finally {
      rmSync(work, { recursive: true });
    }
  }
});

test('the strict smoke workflow keeps child output private without turning failures green', () => {
  const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const step = workflow.jobs.promote.steps.find(candidate => candidate.name === 'Run strict staging smoke');
  for (const variant of ['pass', 'checked-failure', 'early-failure', 'missing-report-on-success', 'passing-report-nonzero-exit']) {
    const work = mkdtempSync(join(tmpdir(), 'trovan-staging-log-'));
    try {
      mkdirSync(join(work, 'scripts'));
      cpSync(new URL('./staging-smoke-receipt.mjs', import.meta.url), join(work, 'scripts/staging-smoke-receipt.mjs'));
      const generatedReport = makeReport(new Date().toISOString());
      if (variant === 'checked-failure') {
        generatedReport.ok = false;
        generatedReport.checks.find(check => check.name === 'billing:stripe-assisted-pilot-lifecycle').status = 'fail';
        generatedReport.checks.push({ name: privateMarker, status: 'fail', reason: privateMarker });
      }
      const fixture = join(work, 'fixture.json');
      writeFileSync(fixture, JSON.stringify(generatedReport));
      const bin = join(work, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'npm'), [
        '#!/bin/bash',
        'printf "%s\\n" "$SMOKE_MARKER"',
        'printf "%s\\n" "$SMOKE_MARKER" >&2',
        'if [[ "$SMOKE_VARIANT" == early-failure ]]; then exit 1; fi',
        'if [[ "$SMOKE_VARIANT" == missing-report-on-success ]]; then exit 0; fi',
        'if [[ -z "$STAGING_SMOKE_DIR" ]]; then exit 1; fi',
        'cp "$REPORT_FIXTURE" "$STAGING_SMOKE_DIR/staging-smoke-results.json"',
        '[[ "$SMOKE_VARIANT" == pass ]]',
      ].join('\n') + '\n', { mode: 0o700 });
      const result = spawnSync('/bin/bash', ['-eu', '-o', 'pipefail', '-c', step.run], {
        cwd: work, encoding: 'utf8', env: {
          PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: work,
          REPORT_FIXTURE: fixture, SMOKE_MARKER: privateMarker, SMOKE_VARIANT: variant,
        },
      });
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(privateMarker));
      assert.equal(result.status, variant === 'pass' ? 0 : 1, variant);
      const savedOutput = join(work, 'trovan-strict-staging-smoke/process.log');
      assert.match(readFileSync(savedOutput, 'utf8'), new RegExp(privateMarker));
      assert.equal(statSync(savedOutput).mode & 0o077, 0);
      assert.equal(statSync(join(work, 'trovan-strict-staging-smoke')).mode & 0o077, 0);
      if (variant === 'checked-failure') {
        assert.match(result.stdout, /billing:stripe-assisted-pilot-lifecycle/);
        assert.equal(JSON.parse(result.stdout).failedCount, 2);
      }
      if (variant === 'early-failure' || variant === 'missing-report-on-success') {
        assert.match(result.stderr, /no completed strict staging report/i);
      }
      if (variant === 'passing-report-nonzero-exit') assert.equal(JSON.parse(result.stdout).ok, false);
    } finally {
      rmSync(work, { recursive: true });
    }
  }
});
