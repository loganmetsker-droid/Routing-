import type { RouteRunDetailRecord, RouteRunStopRecord } from '../api/routeRunsApi';
import { buildRouteDispatchReadiness } from './dispatchExecution';

export function readableStatus(value: string) {
  const label = value.toLowerCase().replace(/_/g, ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function routeHeading(id: string, routeData?: Record<string, unknown> | null) {
  const name = routeData?.routeName;
  if (typeof name === 'string' && name.trim()) return name.trim();
  const key = id.replace(/^route-/i, '');
  if (/^RT-/i.test(key)) return key;
  return 'Route ' + (key.length > 24 ? key.slice(0, 8) + '…' + key.slice(-6) : key);
}

export function isStopClosed(status: string) {
  return ['SERVICED', 'COMPLETED', 'FAILED', 'RESCHEDULED', 'SKIPPED'].includes(status.toUpperCase());
}

export function isRouteClosed(status: string) {
  return ['completed', 'cancelled', 'canceled', 'failed'].includes(status.toLowerCase());
}

// A file or a skip decision alone never proves that a required signature exists.
export function stopProof(stop: RouteRunStopRecord) {
  const proof = stop.proofStatus;
  const required = proof?.proofRequired ?? stop.proofRequired;
  const needs = stop.proofRequirements;
  const needsSignature = Boolean((required || needs?.signature === 'required') && !proof?.signatureCaptured);
  const missing = [
    needsSignature && 'signature',
    needs?.bol === 'required' && !proof?.bolCaptured && 'bill of lading',
    needs?.documents === 'required' && !proof?.documentsCaptured && 'document',
  ].filter(Boolean);
  if (['FAILED', 'SKIPPED', 'RESCHEDULED'].includes(stop.status)) {
    return { label: proof?.proofCaptured ? 'Captured' : 'Not applicable', ready: true };
  }
  if (missing.length || (required && !proof?.requiredProofComplete)) {
    return { label: stop.status === 'SERVICED' ? 'Missing' : proof?.proofCaptured ? 'Incomplete' : 'Not yet added',
      ready: false, reason: needsSignature && missing.length === 1
        ? 'The driver must capture a signature in the driver app.'
        : 'Required: ' + (missing.join(', ') || 'delivery proof') + '.' };
  }
  if (required == null) {
    return { label: 'Unknown', ready: false, reason: 'Refresh to check proof requirements.' };
  }
  return { label: proof?.proofCaptured || required ? 'Captured' : 'Not required', ready: true };
}

// Readiness is the server's decision. The UI also suppresses actions when the
// visible manifest contradicts it. Reservations and cargo are rechecked on POST.
export function startBlocker(detail: RouteRunDetailRecord) {
  const { routeRun: route, exceptions, dispatchReadiness } = detail;
  if (!['planned', 'assigned'].includes(route.status)) return 'Review route readiness in Dispatch before starting.';
  const stops = detail.stops.filter(stop => !isStopClosed(stop.status));
  const visible = buildRouteDispatchReadiness({ route, stops, exceptions });
  if (!visible.ready) return visible.blockers[0].message;
  if (!dispatchReadiness?.ready) {
    return dispatchReadiness?.blockers[0]?.message || 'Start checks are unavailable. Review the route in Dispatch.';
  }
  return null;
}

export function closureBlocker(detail: RouteRunDetailRecord) {
  const { stops, routeRun, stopEvents } = detail;
  if (!stops.length) return 'No stops are recorded on this route.';
  if (stops.some(stop => !isStopClosed(stop.status))) {
    return 'Record an outcome for each stop before closing this route.';
  }
  if (routeRun.jobCount != null && new Set(stops.map(stop => stop.jobId).filter(Boolean)).size < routeRun.jobCount) {
    return 'Check the route manifest. A job has no recorded stop.';
  }
  const outcomes = new Set(stopEvents.map(event => event.routeRunStopId + ':' + event.eventType));
  for (const stop of stops) {
    if (stop.status === 'COMPLETED' || !stop.actualDeparture || !outcomes.has(stop.id + ':' + stop.status)) {
      return 'Check the departure and recorded outcome for stop ' + stop.stopSequence + ' before closing.';
    }
    if (!stopProof(stop).ready) return 'Check required proof for stop ' + stop.stopSequence + ' before closing.';
  }
  return null;
}

export function routeClock(timeZone: string) {
  const date = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric' });
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  function day(value?: string | null) {
    return value && Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : '';
  }
  function when(value?: string | null, sameDay?: string) {
    const calendarDay = day(value);
    if (!calendarDay || !value) return 'Not recorded';
    return (calendarDay === sameDay ? '' : calendarDay + ' · ') + time.format(new Date(value));
  }
  return { day, when };
}
