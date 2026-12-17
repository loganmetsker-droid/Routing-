import type { DispatchExceptionRecord, RouteRunRecord, RouteRunStopRecord } from '../features/dispatch/api/routeRunsApi';
import type { DriverRecord } from '../services/api.types';
import { isDashboardStopComplete } from './dashboardMetrics';

export type TodayAttention = { id: string; title: string; detail: string; action: string; to: string; kind: 'exception' | 'driver' | 'proof' };
export type TodayRoute = { id: string; label: string; driver: string; stops: string; status: string; tone: 'neutral' | 'success' | 'warning' | 'danger'; updatedAt?: string; to: string };
export type TodayActivity = { id: string; title: string; detail: string; at: string; kind: 'exception' | 'stop' };
export type TodayModel = { stops: number; completed: number; active: number; exceptions: number; attention: TodayAttention[]; routes: TodayRoute[]; activity: TodayActivity[] };

const normalized = (value: string | null | undefined) => (value || '').toLowerCase();
const terminal = new Set(['completed', 'cancelled', 'canceled', 'archived']);
const active = new Set(['assigned', 'ready_for_dispatch', 'dispatched', 'in_progress']);
const statusLabel = (value: string) => value.replace(/_/g, ' ').replace(/^./, (char) => char.toUpperCase());
const validTime = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? value : undefined;

export function buildTodayDashboard(input: {
  routes: RouteRunRecord[];
  stops: RouteRunStopRecord[];
  exceptions: DispatchExceptionRecord[];
  drivers: Pick<DriverRecord, 'id' | 'firstName' | 'lastName'>[];
}): TodayModel {
  const { routes, exceptions, drivers } = input;
  const byId = new Map(routes.map((route) => [route.id, route]));
  // Keep every count, row, and event within the same loaded route set.
  const stops = input.stops.filter((stop) => byId.has(stop.routeId));
  const open = exceptions.filter((item) => item.status === 'OPEN' && (!item.routeId || byId.has(item.routeId)));
  const driverNames = new Map(drivers.map((driver) => [driver.id, `${driver.firstName} ${driver.lastName}`.trim()]));
  const attention: TodayAttention[] = [];
  if (open.length) attention.push({ id: 'exceptions', title: `${open.length} open dispatch exception${open.length === 1 ? '' : 's'}`, detail: open[0].message || statusLabel(open[0].code), action: 'Review exceptions', to: '/exceptions', kind: 'exception' });
  const unassigned = routes.filter((route) => !route.driverId && !terminal.has(normalized(route.workflowStatus || route.status)));
  if (unassigned.length) attention.push({ id: 'drivers', title: `${unassigned.length} route${unassigned.length === 1 ? ' needs' : 's need'} a driver`, detail: 'Confirm assignments before dispatching.', action: 'Assign driver', to: '/dispatch', kind: 'driver' });
  const missingProof = stops.filter((stop) => (stop.proofRequired || stop.proofStatus?.proofRequired)
    && (Boolean(stop.actualDeparture) || ['serviced', 'completed', 'delivered'].includes(normalized(stop.status)))
    && stop.proofStatus?.requiredProofComplete === false);
  if (missingProof.length) attention.push({ id: 'proof', title: `${missingProof.length} delivery record${missingProof.length === 1 ? ' needs' : 's need'} proof review`, detail: 'Required proof is incomplete on serviced stops.', action: 'Review records', to: '/pod', kind: 'proof' });
  const rows: TodayRoute[] = routes.map((route) => {
    const routeStops = stops.filter((stop) => stop.routeId === route.id);
    const workflow = normalized(route.workflowStatus || route.status);
    const hasException = open.some((item) => item.routeId === route.id);
    return { id: route.id, label: route.id.replace(/^route[-_]/i, 'Route ').replace(/^run[-_]/i, 'Route '), driver: route.driverId ? driverNames.get(route.driverId) || 'Assigned driver' : 'Unassigned', stops: routeStops.length ? `${routeStops.filter(isDashboardStopComplete).length} / ${routeStops.length}` : '—', status: hasException ? 'Needs attention' : statusLabel(workflow || 'Unknown'), tone: hasException ? 'danger' : ['completed', 'ready_for_dispatch'].includes(workflow) ? 'success' : 'neutral', updatedAt: validTime(route.updatedAt), to: `/route-runs/${encodeURIComponent(route.id)}` };
  });
  const activity: TodayActivity[] = [];
  for (const stop of stops) {
    const at = validTime(stop.actualDeparture) || validTime(stop.actualArrival);
    if (at) activity.push({ id: `stop-${stop.id}`, title: stop.actualDeparture ? 'Stop departed' : 'Stop arrived', detail: `${stop.presentation?.customerName || stop.jobId} · ${rows.find((row) => row.id === stop.routeId)?.label || stop.routeId}`, at, kind: 'stop' });
  }
  for (const item of open) {
    const at = validTime(item.createdAt);
    if (at) activity.push({ id: `exception-${item.id}`, title: item.message || statusLabel(item.code), detail: 'Dispatch exception opened', at, kind: 'exception' });
  }
  activity.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
  return { stops: stops.length, completed: stops.filter(isDashboardStopComplete).length, active: routes.filter((route) => active.has(normalized(route.workflowStatus || route.status))).length, exceptions: open.length, attention, routes: rows, activity: activity.slice(0, 4) };
}
