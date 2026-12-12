import { Processor, Process } from '@nestjs/bull';
import { hasConfirmedCargo } from './cargo-confirmation';
import { cargoBlocker } from '../dispatch/operational-cargo';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { Repository } from 'typeorm';
import { Job as JobEntity, JobStatus } from './entities/job.entity';
import { Route, RouteStatus } from '../dispatch/entities/route.entity';
import { hasVerifiedRoadNetworkRouteEvidence } from '../dispatch/route-quality';
import { Organization } from '../organizations/entities/organization.entity';
import { assertOrganizationServiceActive } from '../organizations/service-access';
import { summarizeBullJobDataForLog } from '../../common/logging/bull-job-log.util';

@Processor('jobs')
export class JobsProcessor {
  private readonly logger = new Logger(JobsProcessor.name);

  constructor(
    @InjectRepository(JobEntity)
    private readonly jobsRepository: Repository<JobEntity>,
  ) {}

  @Process('process-job')
  async handleJobProcessing(job: Job) {
    const summary = summarizeBullJobDataForLog(job.data);
    this.logger.log(`Processing job ${summary.jobId || 'unknown'}`);
    this.logger.debug(`Job data summary: ${JSON.stringify(summary)}`);

    try {
      // Update progress
      await job.progress(10);

      // Simulate job processing (in real implementation, this would:
      // - Assign job to optimal route
      // - Notify drivers
      // - Update job status
      // - Send customer notifications
      // etc.)

      await job.progress(50);

      // Simulate async processing
      await new Promise((resolve) => setTimeout(resolve, 1000));

      await job.progress(100);

      this.logger.log(
        `Successfully processed job ${summary.jobId || 'unknown'}`,
      );

      return {
        success: true,
        jobId: summary.jobId,
        processedAt: new Date().toISOString(),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to process job ${summary.jobId || 'unknown'}: ${errorMessage}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  @Process('assign-to-route')
  async handleRouteAssignment(job: Job) {
    const summary = summarizeBullJobDataForLog(job.data);
    this.logger.log(`Assigning job ${summary.jobId || 'unknown'} to route`);
    this.logger.debug(`Job data summary: ${JSON.stringify(summary)}`);
    const jobId = job?.data?.jobId;
    if (typeof jobId !== 'string' || !isUUID(jobId)) {
      throw new Error('Queued job ID is invalid');
    }

    // Queue records can outlive a manual suspension. Read only the tenant ID
    // here, then lock its organization before acquiring the job/route write
    // locks so the operator's organization-first suspension serializes with us.
    const queuedTenant = await this.jobsRepository.findOne({ where: { id: jobId }, select: { id: true, organizationId: true } });
    if (!queuedTenant) throw new Error(`Queued job not found: ${summary.jobId || 'unknown'}`);
    if (!queuedTenant.organizationId) throw new Error(`Queued job has no organization: ${summary.jobId || 'unknown'}`);

    return this.jobsRepository.manager.transaction(async (manager) => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: queuedTenant.organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new Error('Queued job organization is unavailable');
      await assertOrganizationServiceActive(manager, organization.id);
      const jobs = manager.getRepository(JobEntity);
      const routes = manager.getRepository(Route);
      const queuedJob = await jobs.findOne({
        where: { id: jobId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!queuedJob) {
        throw new Error(`Queued job not found: ${summary.jobId || 'unknown'}`);
      }
      if (!queuedJob.organizationId) {
        throw new Error(`Queued job has no organization: ${summary.jobId || 'unknown'}`);
      }
      if (queuedJob.organizationId !== organization.id) {
        throw new Error('Queued job organization changed before assignment');
      }
      // A retried queue record must not move a job that a prior attempt committed.
      if (queuedJob.assignedRouteId) {
        return {
          success: true,
          jobId: queuedJob.id,
          routeId: queuedJob.assignedRouteId,
          alreadyAssigned: true,
        };
      }

      if (!hasConfirmedCargo(queuedJob)) return { success: false, jobId: queuedJob.id, reason: 'cargo-confirmation-required' };
      const candidateRoutes = await routes.find({
        where: { organizationId: queuedJob.organizationId },
        order: { createdAt: 'ASC' },
      });
      const openRoutes = candidateRoutes
        .filter((route) =>
          route.organizationId === queuedJob.organizationId &&
          [RouteStatus.PLANNED, RouteStatus.ASSIGNED].includes(route.status) &&
          route.jobIds?.includes(queuedJob.id) &&
          !cargoBlocker(queuedJob, route.routeData?.cargoInputs) &&
          hasVerifiedRoadNetworkRouteEvidence(route.routeData),
        )
        .sort((left, right) => (left.jobCount || left.jobIds?.length || 0) - (right.jobCount || right.jobIds?.length || 0));

      const candidate = openRoutes[0];
      if (!candidate) {
        this.logger.warn(`No open route available for queued job ${queuedJob.id}`);
        return { success: false, jobId: queuedJob.id, reason: 'no-open-route-available' };
      }
      // Lock and re-read before modifying the route's JSON job list so concurrent
      // assignments cannot overwrite one another's additions.
      const targetRoute = await routes.findOne({
        where: { id: candidate.id, organizationId: queuedJob.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!targetRoute || ![RouteStatus.PLANNED, RouteStatus.ASSIGNED].includes(targetRoute.status) ||
        !targetRoute.jobIds?.includes(queuedJob.id) || !hasVerifiedRoadNetworkRouteEvidence(targetRoute.routeData) ||
        cargoBlocker(queuedJob, targetRoute.routeData?.cargoInputs)) {
        return { success: false, jobId: queuedJob.id, reason: 'no-open-route-available' };
      }

      // Reconcile only membership already present in the solved route; never append a new stop here.
      targetRoute.jobCount = targetRoute.jobIds.length;
      await routes.save(targetRoute);

      queuedJob.assignedRouteId = targetRoute.id;
      queuedJob.status = JobStatus.SCHEDULED;
      await jobs.save(queuedJob);

      return {
        success: true,
        jobId: queuedJob.id,
        routeId: targetRoute.id,
        assignedAt: new Date().toISOString(),
      };
    });
  }
}
