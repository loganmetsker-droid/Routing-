import { getRouteCompletionBlockers } from './route-completion';
import { RouteRunStop, type RouteRunStopStatus } from './entities/route-run-stop.entity';
import { StopEvent } from './entities/stop-event.entity';
import { ProofArtifact } from './entities/proof-artifact.entity';

const departure = new Date('2026-10-29T12:00:00.000Z');
const drawn = [[{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.6 }]];
const route = (jobIds: string[]) => ({ jobIds });
const stop = (id: string, status: RouteRunStopStatus, options: Partial<RouteRunStop> = {}) => ({
  id, routeId: 'route-1', organizationId: 'org-1', jobId: `job-${id}`, jobStopId: `job-stop-${id}`,
  stopSequence: 1, status, actualDeparture: departure, proofRequired: false, ...options,
}) as RouteRunStop;
const outcome = (stopId: string, eventType: string) => ({
  id: `event-${stopId}`, organizationId: 'org-1', routeRunStopId: stopId,
  eventType, payload: {}, happenedAt: departure,
}) as StopEvent;
const signature = (stopId: string, metadata: Record<string, unknown>) => ({
  id: `proof-${stopId}`, organizationId: 'org-1', routeRunStopId: stopId,
  type: 'SIGNATURE', uri: 'inline-signature', metadata,
}) as ProofArtifact;

describe('route completion outcome guard', () => {
  it('rejects missing stop evidence and route jobs without matching stops', () => {
    expect(getRouteCompletionBlockers(route(['job-a']), [], [], [])).toEqual([{ code: 'NO_STOPS' }]);
    const serviced = stop('a', 'SERVICED');
    expect(getRouteCompletionBlockers(route(['job-a', 'job-b']), [serviced], [outcome('a', 'SERVICED')], []))
      .toContainEqual({ code: 'JOB_WITHOUT_STOP', jobId: 'job-b' });
  });

  it('rejects unresolved stops and terminal states without a recorded departure and matching event', () => {
    const arrived = stop('a', 'ARRIVED', { actualDeparture: null });
    expect(getRouteCompletionBlockers(route(['job-a']), [arrived], [], []))
      .toContainEqual(expect.objectContaining({ code: 'STOP_NOT_TERMINAL', stopId: 'a' }));
    const failed = stop('a', 'FAILED', { actualDeparture: null });
    expect(getRouteCompletionBlockers(route(['job-a']), [failed], [outcome('a', 'FAILED')], []))
      .toContainEqual(expect.objectContaining({ code: 'OUTCOME_NOT_RECORDED', stopId: 'a' }));
    expect(getRouteCompletionBlockers(route(['job-a']), [stop('a', 'FAILED')], [outcome('a', 'ARRIVED')], []))
      .toContainEqual(expect.objectContaining({ code: 'OUTCOME_NOT_RECORDED', stopId: 'a' }));
  });

  it('requires a valid drawn signature for a serviced proof-required stop', () => {
    const serviced = stop('a', 'SERVICED', { proofRequired: true });
    const events = [outcome('a', 'SERVICED')];
    expect(getRouteCompletionBlockers(route(['job-a']), [serviced], events, [signature('a', { signerName: 'Typed only' })]))
      .toContainEqual(expect.objectContaining({ code: 'REQUIRED_PROOF_MISSING', stopId: 'a' }));
    expect(getRouteCompletionBlockers(route(['job-a']), [serviced], events,
      [signature('a', { signerName: 'Jordan', strokes: drawn })])).toEqual([]);
  });

  it('accepts recorded failed, rescheduled, and skipped outcomes without claiming delivery proof', () => {
    const stops = [stop('a', 'FAILED'), stop('b', 'RESCHEDULED'), stop('c', 'SKIPPED')];
    const events = [outcome('a', 'FAILED'), outcome('b', 'RESCHEDULED'), outcome('c', 'SKIPPED')];
    expect(getRouteCompletionBlockers(route(['job-a', 'job-b', 'job-c']), stops, events, [])).toEqual([]);
  });
});
