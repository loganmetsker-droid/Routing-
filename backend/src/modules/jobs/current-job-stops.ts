import { ConflictException } from '@nestjs/common';
import { In, IsNull, type EntityManager, type Repository } from 'typeorm';
import { estimateJobLoad } from '../../../../shared/contracts';
import { JobStop } from './entities/job-stop.entity';
import { Job, JobStatus } from './entities/job.entity';

type Point = JobStop['location'];
export const plannableStatuses = [JobStatus.PENDING, JobStatus.UNSCHEDULED];
export function canClaimJob(job: Job) {
  return !job.archivedAt && !job.assignedRouteId && plannableStatuses.includes(job.status);
}

export function serviceMinutes(job: Job, pickup: boolean) {
  const minutes = Number(job.estimatedDuration);
  return pickup ? Math.max(5, Math.round(minutes / 2) || 10) : Math.max(10, Math.round(minutes) || 15);
}

const instant = (date?: Date | null) => date == null ? null : new Date(date).getTime();

// Legacy dispatch solves before it creates source rows. Carry the inputs with
// the result so a concurrent edit cannot attach a different appointment.
export function deliveryAppointment(job: Job) {
  return JSON.stringify([instant(job.timeWindowStart), instant(job.timeWindowEnd), serviceMinutes(job, false)]);
}

// A solved stop ID represents one immutable appointment, including its service duration.
export function matchesAppointment(job: Job, stop: JobStop) {
  return instant(stop.timeWindowStart) === instant(job.timeWindowStart) &&
    instant(stop.timeWindowEnd) === instant(job.timeWindowEnd) &&
    stop.serviceDurationMinutes === serviceMinutes(job, stop.stopType === 'PICKUP');
}

export function samePoint(a: Point, b: Point) {
  return a == null || b == null ? a == null && b == null : a.lat === b.lat && a.lng === b.lng;
}

export async function readCurrentStops(repo: Repository<JobStop>, jobs: Job[], organizationId: string) {
  const existing = jobs.length ? await repo.find({
    where: { organizationId, jobId: In(jobs.map(j => j.id)), supersededAt: IsNull() },
    order: { stopOrder: 'ASC' },
  }) : [];
  const byJob = new Map<string, JobStop[]>();
  for (const stop of existing) {
    byJob.set(stop.jobId, [...(byJob.get(stop.jobId) ?? []), stop]);
  }
  return byJob;
}

// Call only while holding the tenant's job rows for write. A run may still reference
// the previous stop, so never change its address, coordinates, order or proof links.
export async function currentJobStops(manager: EntityManager, jobs: Job[], organizationId: string) {
  const repo = manager.getRepository(JobStop);
  const byJob = await readCurrentStops(repo, jobs, organizationId);
  for (const job of jobs) {
    const rows = byJob.get(job.id) ?? [];
    const pickup = rows.find(s => s.stopType === 'PICKUP');
    const delivery = rows.find(s => s.stopType === 'DROPOFF' || s.stopType === 'SERVICE');
    if (job.organizationId !== organizationId || rows.some(s => s.organizationId !== organizationId) ||
        (rows.length && (!delivery || rows.length !== (pickup ? 2 : 1)))) {
      throw new ConflictException('Unexpected source stops; review this job before planning.');
    }
    if (delivery && rows.every(stop => matchesAppointment(job, stop)) &&
        delivery.address === job.deliveryAddress && samePoint(delivery.location, job.deliveryLocation) &&
        (job.pickupAddress ? pickup && pickup.address === job.pickupAddress &&
          samePoint(pickup.location, job.pickupLocation) : !pickup)) continue;

    if (rows.length) {
      if (!canClaimJob(job)) {
        throw new ConflictException('Only unassigned pending jobs can replace source stops.');
      }
      const supersededAt = new Date();
      await repo.save(rows.map(s => ({ ...s, supersededAt })));
    }
    const demand = estimateJobLoad({ weight: job.weight, volume: job.volume, quantity: job.quantity,
      routingRequirements: job.routingRequirements });
    const common = {
      organizationId, jobId: job.id, timeWindowStart: job.timeWindowStart, timeWindowEnd: job.timeWindowEnd,
      demandWeightKg: Number(demand.totalWeightKg) || null, demandVolumeM3: Number(demand.totalVolumeM3) || null,
      notes: job.specialInstructions || job.notes || null,
    };
    const generated: JobStop[] = [];
    if (job.pickupAddress) {
      generated.push(repo.create({ ...common, stopOrder: 1, stopType: 'PICKUP', address: job.pickupAddress,
        location: job.pickupLocation ?? null,
        serviceDurationMinutes: serviceMinutes(job, true) }));
    }
    generated.push(repo.create({ ...common, stopOrder: generated.length + 1, stopType: delivery?.stopType ?? 'DROPOFF',
      address: job.deliveryAddress, location: job.deliveryLocation ?? null,
      serviceDurationMinutes: serviceMinutes(job, false) }));
    byJob.set(job.id, await repo.save(generated));
  }
  return byJob;
}
