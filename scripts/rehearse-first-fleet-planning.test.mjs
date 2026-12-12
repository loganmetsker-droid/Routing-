// These are assertion-contract tests only; the real default/--road CLI owns
// independent database, browser, provenance and dispatch evidence.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOfflineRefusal, assertRoadReady, readCollection } from './rehearse-first-fleet-planning.mjs';

const planId = '11111111-2222-4333-8444-555555555555';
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
