import { BadRequestException } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { Route } from './entities/route.entity';
import { RouteStatus, RouteWorkflowStatus } from './entities/route.entity';
import { RouteRunStop } from './entities/route-run-stop.entity';
import { StopEvent } from './entities/stop-event.entity';
import { ProofArtifact } from './entities/proof-artifact.entity';
import { hasDrawableSignature } from './signature-proof';
import { routeEventTime } from './route-event-time';
import { Job, JobStatus } from '../jobs/entities/job.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';

const TERMINAL_STOP_STATUSES = ['SERVICED', 'FAILED', 'RESCHEDULED', 'SKIPPED'] as const;
const TERMINAL_STOP_STATUS_SET = new Set<string>(TERMINAL_STOP_STATUSES);

export type RouteCompletionBlocker = {
  code: 'NO_STOPS' | 'JOB_WITHOUT_STOP' | 'STOP_NOT_TERMINAL' | 'OUTCOME_NOT_RECORDED' | 'REQUIRED_PROOF_MISSING';
  stopId?: string;
  jobId?: string;
  stopSequence?: number;
  status?: string;
};

export function getRouteCompletionBlockers(
  route: Pick<Route, 'jobIds'>,
  stops: RouteRunStop[],
  events: StopEvent[],
  proofs: ProofArtifact[],
): RouteCompletionBlocker[] {
  const blockers: RouteCompletionBlocker[] = [];
  if (stops.length === 0) return [{ code: 'NO_STOPS' }];

  const jobsWithStops = new Set(stops.map((stop) => stop.jobId));
  for (const jobId of route.jobIds || []) {
    if (!jobsWithStops.has(jobId)) blockers.push({ code: 'JOB_WITHOUT_STOP', jobId });
  }

  const recordedOutcomes = new Set(events.map((event) => `${event.routeRunStopId}:${event.eventType}`));
  const drawableSignatures = new Set(proofs
    .filter((proof) => String(proof.type).toUpperCase() === 'SIGNATURE' &&
      hasDrawableSignature(proof.metadata))
    .map((proof) => proof.routeRunStopId));

  for (const stop of stops) {
    const identity = { stopId: stop.id, stopSequence: stop.stopSequence, status: stop.status };
    if (!TERMINAL_STOP_STATUS_SET.has(stop.status)) {
      blockers.push({ code: 'STOP_NOT_TERMINAL', ...identity });
      continue;
    }
    if (!stop.actualDeparture || !recordedOutcomes.has(`${stop.id}:${stop.status}`)) {
      blockers.push({ code: 'OUTCOME_NOT_RECORDED', ...identity });
    }
    if (stop.status === 'SERVICED' && stop.proofRequired && !drawableSignatures.has(stop.id)) {
      blockers.push({ code: 'REQUIRED_PROOF_MISSING', ...identity });
    }
  }
  return blockers;
}

/** Run inside the caller's locked route transaction so stop/proof writes cannot race completion. */
export async function assertRouteCompletionReady(manager: EntityManager, route: Route): Promise<RouteRunStop[]> {
  if (!route.organizationId) throw new BadRequestException('Organization scope is required for route completion');
  const stops = await manager.getRepository(RouteRunStop).find({
    where: { routeId: route.id, organizationId: route.organizationId },
    order: { stopSequence: 'ASC' },
  });
  const stopIds = stops.map((stop) => stop.id);
  const events = stopIds.length > 0
    ? await manager.getRepository(StopEvent).find({
      where: {
        organizationId: route.organizationId,
        routeRunStopId: In(stopIds),
        eventType: In([...TERMINAL_STOP_STATUSES]),
      },
    })
    : [];
  const requiredStopIds = stops.filter((stop) => stop.status === 'SERVICED' && stop.proofRequired)
    .map((stop) => stop.id);
  const proofs = requiredStopIds.length > 0
    ? await manager.getRepository(ProofArtifact).find({
      where: { organizationId: route.organizationId, routeRunStopId: In(requiredStopIds) },
    })
    : [];
  const blockers = getRouteCompletionBlockers(route, stops, events, proofs);
  if (blockers.length > 0) {
    throw new BadRequestException({
      message: 'Route cannot be completed until every stop has a recorded terminal outcome and required proof',
      blockers,
    });
  }
  return stops;
}

/** Apply the same completion outcome to route runs, jobs, and fleet in one locked transaction. */
export async function reconcileRouteCompletion(manager: EntityManager, route: Route): Promise<void> {
  if (!route.organizationId) throw new BadRequestException('Organization scope is required for route completion');
  const activeJobIds = [...new Set(route.jobIds || [])];
  if (activeJobIds.length !== (route.jobIds || []).length) {
    throw new BadRequestException('ROUTE_QUALITY_OR_JOB_SET_INVALID');
  }
  if (activeJobIds.length > 0) {
    const jobs = await manager.getRepository(Job).createQueryBuilder('job')
      .where('job.id IN (:...jobIds)', { jobIds: activeJobIds })
      .andWhere('job.organizationId = :organizationId', { organizationId: route.organizationId })
      .orderBy('job.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
    if (jobs.length !== activeJobIds.length || jobs.some((job) =>
      job.assignedRouteId && job.assignedRouteId !== route.id)) {
      throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
    }
  }

  const completedStops = await assertRouteCompletionReady(manager, route);

  // Removed reroute stops remain in history but their jobs are no longer active
  // on this route. Any non-serviced active job returns to the unassigned pool.
  const activeJobIdSet = new Set(activeJobIds);
  const followUpJobIds = [...new Set(completedStops
    .filter((stop) => activeJobIdSet.has(stop.jobId) && stop.status !== 'SERVICED')
    .map((stop) => stop.jobId))];
  const followUpJobIdSet = new Set(followUpJobIds);
  const servicedJobIds = activeJobIds.filter((jobId) => !followUpJobIdSet.has(jobId));
  const completedAt = routeEventTime();
  route.status = RouteStatus.COMPLETED;
  route.workflowStatus = RouteWorkflowStatus.COMPLETED;
  route.completedAt = completedAt;
  route.jobIds = servicedJobIds;
  route.jobCount = servicedJobIds.length;

  if (route.vehicleId) {
    await manager.getRepository(Vehicle).update(
      { id: route.vehicleId, organizationId: route.organizationId },
      { status: 'available' },
    );
  }
  if (servicedJobIds.length > 0) {
    const completion = await manager.getRepository(Job).createQueryBuilder()
      .update()
      .set({ status: JobStatus.COMPLETED, completedAt })
      .where('id IN (:...ids)', { ids: servicedJobIds })
      .andWhere('organization_id = :organizationId', { organizationId: route.organizationId })
      .andWhere('(assigned_route_id IS NULL OR assigned_route_id = :routeId)', { routeId: route.id })
      .execute();
    if (completion.affected !== servicedJobIds.length) {
      throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
    }
  }
  if (followUpJobIds.length > 0) {
    const followUp = await manager.getRepository(Job).createQueryBuilder()
      .update()
      .set({ status: JobStatus.PENDING, assignedRouteId: null, completedAt: null })
      .where('id IN (:...ids)', { ids: followUpJobIds })
      .andWhere('organization_id = :organizationId', { organizationId: route.organizationId })
      .andWhere('assigned_route_id = :routeId', { routeId: route.id })
      .execute();
    if (followUp.affected !== followUpJobIds.length) {
      throw new BadRequestException('JOBS_ALREADY_ASSIGNED_OR_UNAVAILABLE');
    }
  }
}
