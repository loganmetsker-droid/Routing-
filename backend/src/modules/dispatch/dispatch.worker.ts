import { ForbiddenException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Job, JobStatus, JobPriority } from '../jobs/entities/job.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { DispatchService } from './dispatch.service';
import { DispatchGateway } from './dispatch.gateway';
import { RuntimeStatusService } from '../../common/runtime/runtime-status.service';
import {
  normalizeOptimizationObjective,
  type OptimizationObjective,
} from '../../../../shared/contracts';

@Injectable()
export class DispatchWorker implements OnModuleInit {
  private readonly logger = new Logger(DispatchWorker.name);

  constructor(
    @InjectRepository(Vehicle)
    private readonly vehicleRepository: Repository<Vehicle>,
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    private readonly configService: ConfigService,
    private readonly dispatchService: DispatchService,
    private readonly dispatchGateway: DispatchGateway,
    private readonly runtimeStatusService: RuntimeStatusService,
  ) {}

  onModuleInit() {
    this.runtimeStatusService.registerWorker();
  }

  private resolveOptimizationObjective(
    objective?: string | null,
  ): OptimizationObjective {
    return normalizeOptimizationObjective(
      objective ||
        this.configService.get<string>('ROUTE_OPTIMIZATION_DEFAULT_OBJECTIVE') ||
        'distance',
    );
  }

  /**
   * Route-planning worker that runs every minute. It never starts a route:
   * a driver must be assigned and dispatch readiness reviewed separately.
   * 1. Finds pending jobs from the queue
   * 2. Finds available vehicles
   * 3. Calls routing-service to optimize routes
   * 4. Creates route entities
   * 5. Leaves route plans for explicit assignment and start
   */
  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'auto-dispatch',
    timeZone: 'UTC',
  })
  async handleAutoDispatch() {
    return this.runAutoDispatch(this.resolveOptimizationObjective());
  }

  private async runAutoDispatch(
    objective: OptimizationObjective,
    organizationScopeId?: string,
  ) {
    const startTime = Date.now();
    this.runtimeStatusService.markWorkerRunStarted();
    this.logger.log('🔄 [DISPATCH:START] Auto-dispatch worker initiated');

    try {
      // Step 1: Query pending jobs
      this.logger.log('[DISPATCH:STEP1] Querying pending jobs from database...');
      const pendingJobsQuery = this.jobRepository
        .createQueryBuilder('job')
        .where('job.status = :status', { status: JobStatus.PENDING })
        .andWhere('job.assigned_route_id IS NULL')
        .andWhere('job.organization_id IS NOT NULL')
        .leftJoin(OrganizationServiceAccess, 'serviceAccess', 'serviceAccess.organizationId = job.organizationId')
        .andWhere('(serviceAccess.status IS NULL OR serviceAccess.status = :activeStatus)', {
          activeStatus: 'active',
        });
      if (!organizationScopeId) {
        pendingJobsQuery.andWhere('job.auto_dispatch_held_at IS NULL');
      }
      if (organizationScopeId) {
        pendingJobsQuery.andWhere('job.organization_id = :organizationId', {
          organizationId: organizationScopeId,
        });
      }
      const pendingJobs = await pendingJobsQuery.orderBy(
          `CASE
            WHEN job.priority = '${JobPriority.URGENT}' THEN 1
            WHEN job.priority = '${JobPriority.HIGH}' THEN 2
            WHEN job.priority = '${JobPriority.NORMAL}' THEN 3
            ELSE 4
          END`,
        )
        .addOrderBy('job.time_window_start', 'ASC')
        .limit(50)
        .getMany();

      if (pendingJobs.length === 0) {
        this.logger.debug('[DISPATCH:STEP1] No pending jobs found - skipping dispatch cycle');
        return { success: true, message: 'No pending jobs to plan', routesCreated: 0, routesStarted: 0 };
      }

      this.logger.log(
        `[DISPATCH:STEP1] Found ${pendingJobs.length} pending jobs: [${pendingJobs.map(j => j.id.substring(0, 8)).join(', ')}]`,
      );

      const plannedRoutes = [];
      const failedVehicles = [];
      const jobsByOrganization = pendingJobs.reduce<Map<string, Job[]>>((groups, job) => {
        if (!job.organizationId || (organizationScopeId && job.organizationId !== organizationScopeId)) return groups;
        groups.set(job.organizationId, [...(groups.get(job.organizationId) || []), job]);
        return groups;
      }, new Map());

      for (const [organizationId, organizationJobs] of jobsByOrganization) {
        const availableVehicles = await this.vehicleRepository.find({
          where: { status: 'available', organizationId },
          take: 10,
        });
        if (availableVehicles.length === 0) {
          this.logger.warn(`[DISPATCH:STEP2] No available vehicles for organization ${organizationId}`);
          continue;
        }
        const jobsPerVehicle = Math.ceil(organizationJobs.length / availableVehicles.length);
        let jobIndex = 0;

        for (const vehicle of availableVehicles) {
          const vehicleJobs = organizationJobs.slice(jobIndex, jobIndex + jobsPerVehicle);

          if (vehicleJobs.length === 0) break;

        this.logger.log(
          `[DISPATCH:STEP4] Creating route for vehicle ${vehicle.id.substring(0, 8)} with ${vehicleJobs.length} jobs`,
        );

        try {
          // Step 4: Create optimized route via routing service
          this.logger.log(
            `[DISPATCH:STEP4] Invoking DispatchService.create() for vehicle ${vehicle.id.substring(0, 8)}...`,
          );
          const workerActor = { organizationId, roles: ['DISPATCHER'], email: 'auto-dispatch@system.local' };
          const route = await this.dispatchService.create({
              vehicleId: vehicle.id,
              jobIds: vehicleJobs.map((j) => j.id),
              objective,
            }, workerActor);
          this.logger.log(
            `[DISPATCH:STEP4] Route ${route.id.substring(0, 8)} created successfully`,
          );

          // Route creation emits the plan event. Never infer a driver or send
          // a route into live execution from this unattended worker.
          plannedRoutes.push(route);
          this.logger.log(`[DISPATCH:STEP5] Route ${route.id.substring(0, 8)} awaits driver assignment and start`);

            jobIndex += vehicleJobs.length;
        } catch (error) {
          const errorDetails = {
            vehicleId: vehicle.id,
            jobIds: vehicleJobs.map((j) => j.id),
            errorType: error.constructor.name,
            errorMessage: error.message,
          };
          this.logger.error(
            `[DISPATCH:ERROR] Failed to create route for vehicle ${vehicle.id.substring(0, 8)}: ${error.message}`,
            JSON.stringify(errorDetails),
          );
          failedVehicles.push(errorDetails);
          // Continue with next vehicle
          }
        }
      }

      const duration = Date.now() - startTime;
      this.logger.log(
        `[DISPATCH:COMPLETE] Planning finished in ${duration}ms. Plans created: ${plannedRoutes.length}, Started: 0, Failed: ${failedVehicles.length}`,
      );
      this.runtimeStatusService.markWorkerRunCompleted(duration);

      return {
        success: true,
        message: 'Route plans created for review; no routes started',
        routesCreated: plannedRoutes.length,
        routesStarted: 0,
        routeIds: plannedRoutes.map((r) => r.id),
        failedVehicles: failedVehicles.length > 0 ? failedVehicles : undefined,
        durationMs: duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      this.runtimeStatusService.markWorkerRunFailed(error.message, duration);
      this.logger.error(
        `[DISPATCH:FATAL] Auto-dispatch worker failed after ${duration}ms: ${error.message}`,
        error.stack,
      );
      throw new Error(`Auto-dispatch failed: ${error.message}`);
    }
  }

  /**
   * Manual trigger for testing - returns dispatch result
   */
  async manualDispatch(
    objective: string | null | undefined,
    organizationId: string,
  ): Promise<{
    success: boolean;
    message?: string;
    error?: string;
    routesCreated?: number;
    routesStarted?: number;
    routeIds?: string[];
    failedVehicles?: any[];
    durationMs?: number;
    pendingJobCount?: number;
  }> {
    if (!organizationId) {
      throw new ForbiddenException('Organization context required');
    }
    this.logger.log('🔧 [DISPATCH:MANUAL] Manual dispatch triggered via API');
    this.runtimeStatusService.touchWorkerHeartbeat();
    const result = await this.runAutoDispatch(
      this.resolveOptimizationObjective(objective),
      organizationId,
    );
    return result || { success: true, message: 'Planning completed; no routes started', routesCreated: 0, routesStarted: 0 };
  }
}
