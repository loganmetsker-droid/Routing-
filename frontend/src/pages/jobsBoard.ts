import type { JobRecord } from '../services/api.types';

export type JobLane = 'needs' | 'ready' | 'assigned' | 'closed';

export function jobLane(job: JobRecord, hasRoute = false): JobLane {
  const status = String(job.status || '').toLowerCase();
  if (['completed', 'cancelled', 'failed', 'archived'].includes(status)) return 'closed';
  if (hasRoute || job.assignedRouteId || ['assigned', 'in_progress'].includes(status)) return 'assigned';
  return job.routingReadiness?.status === 'routable' ? 'ready' : 'needs';
}

export function jobAttentionLabel(job: JobRecord): string {
  if (!job.deliveryAddress?.trim()) return 'Missing delivery address';
  if (!(job.timeWindow?.start || job.timeWindowStart) || !(job.timeWindow?.end || job.timeWindowEnd)) return 'Missing time window';
  const status = job.routingReadiness?.status;
  if (status === 'capacity_risk') return 'Review capacity';
  if (status === 'access_risk') return 'Review access';
  if (status === 'appointment_risk') return 'Review appointment';
  return 'Review job details';
}
