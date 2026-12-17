import { describe, expect, it } from 'vitest';
import { buildTodayDashboard } from './todayDashboardModel';
import type { RouteRunStopRecord } from '../features/dispatch/api/routeRunsApi';

const stop = (id: string, routeId: string, extra: Partial<RouteRunStopRecord> = {}): RouteRunStopRecord => ({ id, routeId, jobId: id, jobStopId: id, stopSequence: 1, status: 'PENDING', ...extra });

describe('Today dashboard source consistency', () => {
  it('does not call terminal routes active or create attention items for their missing assignments', () => {
    const model = buildTodayDashboard({ routes: [{ id: 'complete', status: 'completed' }, { id: 'cancelled', status: 'cancelled' }], stops: [], exceptions: [], drivers: [] });
    expect(model.active).toBe(0);
    expect(model.attention).toEqual([]);
    expect(model.routes[0]).toMatchObject({ stops: '—', status: 'Completed', tone: 'success' });
  });
  it('keeps orphan stops and exceptions out of route totals and never invents on-time telemetry', () => {
    const model = buildTodayDashboard({ routes: [{ id: 'route-01', status: 'in_progress', driverId: 'd1' }], stops: [stop('a', 'route-01'), stop('b', 'route-01', { status: 'SERVICED' }), stop('other', 'unloaded', { status: 'SERVICED' })], exceptions: [{ id: 'other', routeId: 'unloaded', code: 'DELAY', message: 'Other route', status: 'OPEN' }], drivers: [{ id: 'd1', firstName: 'Maya', lastName: 'Chen' }] });
    expect(model).toMatchObject({ stops: 2, completed: 1, active: 1, exceptions: 0 });
    expect(model.routes[0]).toMatchObject({ driver: 'Maya Chen', stops: '1 / 2', status: 'In progress', updatedAt: undefined });
    expect(model.activity).toEqual([]);
  });
  it('only flags confirmed proof gaps after service and sorts activity by actual time', () => {
    const missing = { proofRequired: true, proofCaptured: false, signatureCaptured: false, bolCaptured: false, documentsCaptured: false, bolSkipped: false, documentsSkipped: false, requiredProofComplete: false, proofCount: 0, capturedCount: 0, skippedCount: 0 };
    const model = buildTodayDashboard({ routes: [{ id: 'r', status: 'in_progress' }], stops: [stop('pending', 'r', { proofRequired: true, proofStatus: missing }), stop('unknown', 'r', { status: 'SERVICED', proofRequired: true }), stop('done', 'r', { status: 'SERVICED', proofStatus: missing, actualDeparture: '2026-09-08T15:00:00Z' })], exceptions: [{ id: 'e', routeId: 'r', code: 'DELAY', message: 'Delay reported', status: 'OPEN', createdAt: '2026-09-08T16:00:00Z' }], drivers: [] });
    expect(model.attention.find((item) => item.id === 'proof')?.title).toBe('1 delivery record needs proof review');
    expect(model.activity.map((event) => event.id)).toEqual(['exception-e', 'stop-done']);
    expect(model.routes[0]).toMatchObject({ status: 'Needs attention', tone: 'danger' });
  });
  it('shows ready routes as success while open exceptions take precedence', () => {
    const model = buildTodayDashboard({
      routes: [{ id: 'ready', status: 'planned', workflowStatus: 'ready_for_dispatch' }, { id: 'blocked', status: 'ready_for_dispatch' }, { id: 'planned', status: 'planned' }],
      stops: [],
      exceptions: [{ id: 'e', routeId: 'blocked', code: 'DELAY', message: 'Review required', status: 'OPEN' }],
      drivers: [],
    });
    expect(model.routes[0]).toMatchObject({ status: 'Ready for dispatch', tone: 'success' });
    expect(model.routes[1]).toMatchObject({ status: 'Needs attention', tone: 'danger' });
    expect(model.routes[2]).toMatchObject({ status: 'Planned', tone: 'neutral' });
  });
});
