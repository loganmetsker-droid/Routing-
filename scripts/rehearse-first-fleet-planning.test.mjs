// These are assertion-contract tests only; the real default/--road CLI owns
// independent database, browser, provenance and dispatch evidence.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertOfflineRefusal, assertRoadReady, assertSentNotStarted, readCollection, runPlanningJourney } from './rehearse-first-fleet-planning.mjs';

const planId = '11111111-2222-4333-8444-555555555555';
test('exports must follow the stop, even when the visit order changes', async () => {
  const { assertProofCsv, assertReport } = await import('./first-fleet-exports.mjs');
  const visits = [
    { routeId: 'r', stopId: 's2', jobId: 'j2', signatureRequired: false },
    { routeId: 'r', stopId: 's1', jobId: 'j1', signatureRequired: true },
  ];
  const csv = [
    '"POD ID","Evidence status","Operational time","Customer","Driver","Route","Stop","Job"',
    '"s1","Evidence complete","time","Test, ""quoted""","D","r","2","j1"',
    '"s2","Not required","time","Test","D","r","1","j2"',
  ].join('\n');
  assertProofCsv(csv, visits);
  for (const change of [csv.replace('j1', 'j2'), csv.replace('s2', 's1'), csv.replace('Evidence complete', 'Evidence missing'),
    csv.replace('"r"', '"other"'), csv.replace('"D"', '"D","extra"'), csv.replace('"j1"', 'j1')]) {
    assert.throws(() => assertProofCsv(change, visits));
  }
  assert.throws(() => assertProofCsv(csv, []));
  const report = { routeStatusBreakdown: [{ status: 'completed', count: 1 }], operations: { totalRouteRuns: 1 }, workload: { servicedStops: 2 } };
  assertReport(report, visits);
  assert.throws(() => assertReport({ ...report, routeStatusBreakdown: [] }, visits));
  assert.throws(() => assertReport(report, []));
});

test('dispatch needs a receipt for the same route and must not start it', () => {
  const sent = { id: planId, status: 'assigned', dispatchedAt: '2030-01-02T15:00:00Z', actualStart: null };
  assertSentNotStarted(sent, planId);
  for (const change of [
    { id: '21111111-2222-4333-8444-555555555555' }, { dispatchedAt: null }, { dispatchedAt: 'unknown' },
    { actualStart: sent.dispatchedAt }, { status: 'in_progress' },
  ]) assert.throws(() => assertSentNotStarted({ ...sent, ...change }, planId));
});

test('browser actions require a local road fixture and reject external targets before setup', async () => {
  await assert.rejects(runPlanningJourney({}, false, { browserActions: true }), /requires the local road fixture/);
  await assert.rejects(runPlanningJourney({}, true, { correctStops: true }), /Corrections require browser handoff/);
  const script = fileURLToPath(new URL('./rehearse-first-fleet-restored-proof.mjs', import.meta.url));
  for (const args of [['--browser-actions'], ['--same-jobs', '--browser-actions', '--target'],
    ['--corrected-stops', '--browser-actions', '--target'], ['--same-jobs', '--corrected-stops']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: {}, timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No targets or files may be supplied/);
  }
});

test('HTTP collection adapter never substitutes invented scores, groups or route runs', () => {
  const items = [{ id: planId }];
  assert.equal(readCollection({ total: 1, items }, 'routeRuns').routeRuns, items);
  assert.equal(readCollection({ groups: items }, 'groups').groups, items);
  assert.throws(() => readCollection({}, 'blockers'));
  assert.throws(() => readCollection({ total: 2, items }, 'groups'));
});

const build = () => {
  const proof = { type: 'OPTIMIZER_PROVENANCE', solver: 'google-or-tools', solverVersion: 'test-shape',
    matrixProvider: 'private-kc-osrm-ch', matrixMode: 'road_network', fallbackUsed: false, solveDurationMs: 5,
    locationCount: 4, coordinateCoveragePercent: 100 };
  return { proof, draft: { routePlan: { id: planId, warnings: [proof] } },
    ready: { routePlanId: planId, ready: true, blockers: [], blockingBlockers: [], decisions: [],
      summary: { acceptedRiskCount: 0, blockingCount: 0 } } };
};

test('readiness is bound to this plan and one complete non-degraded solver assessment', () => {
  const { proof, draft, ready } = build();
  assert.equal(assertRoadReady(draft, ready), proof);
  assert.throws(() => assertRoadReady(draft, { ...ready, routePlanId: 'an unrelated plan' }));
  assert.throws(() => assertRoadReady({ routePlan: { id: planId, warnings: [] } }, ready));
  assert.throws(() => assertRoadReady({ routePlan: { id: planId, warnings: [proof, proof] } }, ready));
  assert.throws(() => assertRoadReady({ routePlan: { id: planId, warnings: [proof, { type: 'OPTIMIZER_FALLBACK' }] } }, ready));
});

test('an estimated, incomplete, human-overridden or stale assessment never qualifies', () => {
  for (const override of [{ matrixMode: 'estimated' }, { fallbackUsed: true }, { matrixProvider: 'trovan-estimated' },
    { locationCount: 0 }, { coordinateCoveragePercent: 99 }, { solverVersion: '' }, { solveDurationMs: -1 }]) {
    const { proof, draft, ready } = build(); Object.assign(proof, override);
    assert.throws(() => assertRoadReady(draft, ready));
  }
  for (const override of [{ ready: false }, { decisions: [{}] }, { blockers: [{}] },
    { blockingBlockers: [{ code: 'JOB_MISSING_DATA' }] }, { summary: { acceptedRiskCount: 1, blockingCount: 0 } }]) {
    const { draft, ready } = build();
    assert.throws(() => assertRoadReady(draft, { ...ready, ...override }));
  }
});

test('offline success requires a real refusal reason AND both individually non-overridable road blockers', () => {
  const draft = { routePlan: { id: planId, warnings: [{ type: 'OPTIMIZER_FALLBACK' }] } };
  const codes = ['OPTIMIZER_INPUT_DEGRADED', 'OPTIMIZER_PROVENANCE_UNVERIFIED'];
  const ready = { routePlanId: planId, ready: false, blockingBlockers: codes.map(code => ({ code, canAcceptRisk: false })),
    summary: { acceptedRiskCount: 0 } };
  const rejected = { status: 400, message: 'Route plan is not ready to publish.' };
  assert.doesNotThrow(() => assertOfflineRefusal(draft, ready, rejected));
  for (const invalid of [{ status: 201, message: rejected.message }, { status: 400, message: 'Malformed payload' },
    { status: 503, message: 'Service unavailable' }]) assert.throws(() => assertOfflineRefusal(draft, ready, invalid));
  for (const override of [{ blockingBlockers: [ready.blockingBlockers[0]] }, { ready: true }, { routePlanId: 'other' },
    { blockingBlockers: [...ready.blockingBlockers, { code: 'JOB_MISSING_DATA', canAcceptRisk: false }] },
    { blockingBlockers: [ready.blockingBlockers[0], { code: codes[1], canAcceptRisk: true }] },
    { blockingBlockers: ready.blockingBlockers.map(b => ({ ...b, acceptedDecision: {} })) }]) {
    assert.throws(() => assertOfflineRefusal(draft, { ...ready, ...override }, rejected));
  }
});
