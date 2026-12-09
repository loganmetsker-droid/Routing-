import {
  Controller,
  ForbiddenException,
  Get,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, EntityManager, In, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { Public } from '../../common/decorators/public.decorator';
import { ApiKeyAuthGuard } from '../platform/api-key-auth.guard';
import { Job } from '../jobs/entities/job.entity';
import { Customer } from '../customers/entities/customer.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Route, RouteStatus, RouteWorkflowStatus } from '../dispatch/entities/route.entity';
import { RouteRunStop } from '../dispatch/entities/route-run-stop.entity';
import { DispatchException } from '../dispatch/entities/dispatch-exception.entity';
import { ProofArtifact } from '../dispatch/entities/proof-artifact.entity';
import { Telemetry } from '../tracking/entities/telemetry.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { maskJobAccessCode } from '../../common/security/access-code-crypto.service';

const TRACKING_LOCATION_MAX_AGE_MS = 5 * 60_000;

type ApiKeyRequest = {
  apiKey: {
    organizationId: string;
    scopes: string[];
  };
};

@ApiTags('public-api', 'integrations')
@ApiSecurity('x-api-key')
@Public()
@UseGuards(ApiKeyAuthGuard)
@Controller('v1')
export class PublicApiController {
  constructor(
    @InjectRepository(Job)
    private readonly jobs: Repository<Job>,
    @InjectRepository(Customer)
    private readonly customers: Repository<Customer>,
    @InjectRepository(Driver)
    private readonly drivers: Repository<Driver>,
    @InjectRepository(Vehicle)
    private readonly vehicles: Repository<Vehicle>,
    @InjectRepository(Route)
    private readonly routes: Repository<Route>,
    @InjectRepository(RouteRunStop)
    private readonly routeRunStops: Repository<RouteRunStop>,
    @InjectRepository(DispatchException)
    private readonly exceptions: Repository<DispatchException>,
    @InjectRepository(ProofArtifact)
    private readonly proofs: Repository<ProofArtifact>,
    @InjectRepository(Telemetry)
    private readonly telemetry: Repository<Telemetry>,
  ) {}

  private requireScope(req: ApiKeyRequest, scope: string) {
    const scopes = req.apiKey.scopes || [];
    if (!scopes.includes(scope) && !scopes.includes('*') && !scopes.includes(`${scope.split(':')[0]}:*`)) {
      throw new ForbiddenException(`API key missing required scope: ${scope}`);
    }
  }

  private withActiveLocationRead<T>(req: ApiKeyRequest, read: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.routes.manager.transaction(async (manager) => {
      // Service suspension takes this organization's write lock first. Keep the
      // shared lock until every location-bearing query has completed so a key
      // admitted by the guard cannot read coordinates after suspension wins.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: req.apiKey.organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new ForbiddenException('Organization service unavailable');
      const access = await manager.getRepository(OrganizationServiceAccess)
        .findOneBy({ organizationId: req.apiKey.organizationId });
      if (access?.status === 'suspended') throw new ForbiddenException('Organization service unavailable');
      return read(manager);
    });
  }

  @Get('jobs')
  async listJobs(@Req() req: ApiKeyRequest) {
    this.requireScope(req, 'jobs:read');
    return {
      jobs: (await this.jobs.find({
        where: { organizationId: req.apiKey.organizationId },
        order: { createdAt: 'DESC' },
        take: 250,
      })).map(maskJobAccessCode),
    };
  }

  @Get('jobs/:id')
  async jobDetail(@Req() req: ApiKeyRequest, @Param('id') id: string) {
    this.requireScope(req, 'jobs:read');
    return {
      job: maskJobAccessCode(await this.jobs.findOneOrFail({
        where: { id, organizationId: req.apiKey.organizationId },
      })),
    };
  }

  @Get('customers')
  async listCustomers(@Req() req: ApiKeyRequest) {
    this.requireScope(req, 'customers:read');
    return {
      customers: await this.customers.find({
        where: { organizationId: req.apiKey.organizationId },
        order: { createdAt: 'DESC' },
        take: 250,
      }),
    };
  }

  @Get('drivers')
  async listDrivers(@Req() req: ApiKeyRequest) {
    this.requireScope(req, 'drivers:read');
    return this.withActiveLocationRead(req, async (manager) => ({
      drivers: await manager.getRepository(Driver).find({
        where: { organizationId: req.apiKey.organizationId },
        order: { createdAt: 'DESC' },
        take: 250,
      }),
    }));
  }

  @Get('vehicles')
  async listVehicles(@Req() req: ApiKeyRequest) {
    this.requireScope(req, 'vehicles:read');
    return this.withActiveLocationRead(req, async (manager) => ({
      vehicles: await manager.getRepository(Vehicle).find({
        where: { organizationId: req.apiKey.organizationId },
        order: { createdAt: 'DESC' },
        take: 250,
      }),
    }));
  }

  @Get('route-runs')
  async listRouteRuns(@Req() req: ApiKeyRequest) {
    this.requireScope(req, 'route-runs:read');
    return {
      routeRuns: await this.routes.find({
        where: { organizationId: req.apiKey.organizationId },
        order: { createdAt: 'DESC' },
        take: 250,
      }),
    };
  }

  @Get('route-runs/:id')
  async routeRunDetail(@Req() req: ApiKeyRequest, @Param('id') id: string) {
    this.requireScope(req, 'route-runs:read');
    const routeRun = await this.routes.findOneOrFail({
      where: { id, organizationId: req.apiKey.organizationId },
    });
    const stops = await this.routeRunStops.find({
      where: {
        routeId: id,
        organizationId: req.apiKey.organizationId,
      },
      order: { stopSequence: 'ASC' },
    });
    const stopIds = stops.map((stop) => stop.id);
    return {
      routeRun,
      stops,
      exceptions: await this.exceptions.find({
        where: { routeId: id, organizationId: req.apiKey.organizationId },
        order: { createdAt: 'DESC' },
      }),
      proofArtifacts: stopIds.length
        ? await this.proofs.find({
            where: { routeRunStopId: In(stopIds), organizationId: req.apiKey.organizationId },
            order: { createdAt: 'DESC' },
          })
        : [],
    };
  }

  @Get('route-runs/:id/tracking')
  async routeRunTracking(@Req() req: ApiKeyRequest, @Param('id') id: string) {
    this.requireScope(req, 'route-runs:read');
    return this.withActiveLocationRead(req, async (manager) => {
      const routes = manager.getRepository(Route);
      const routeRun = await routes.findOneOrFail({
        where: { id, organizationId: req.apiKey.organizationId },
      });
      const now = new Date();
      const startedAt = routeRun.actualStart instanceof Date ? routeRun.actualStart.getTime() : NaN;
      const live = routeRun.status === RouteStatus.IN_PROGRESS &&
        routeRun.workflowStatus !== RouteWorkflowStatus.COMPLETED &&
        routeRun.workflowStatus !== RouteWorkflowStatus.CANCELLED &&
        !routeRun.completedAt && !routeRun.deletedAt && !!routeRun.vehicleId &&
        Number.isFinite(startedAt) && startedAt <= now.getTime();
      if (!live) return { routeRun, latestTelemetry: null };

      // A stale active route must not follow a vehicle into another journey.
      const competingRoute = await routes.findOne({
        where: { id: Not(id), organizationId: req.apiKey.organizationId,
          vehicleId: routeRun.vehicleId, actualStart: MoreThanOrEqual(routeRun.actualStart!) },
        select: { id: true },
        withDeleted: true,
      });
      const latestTelemetry = competingRoute ? null : await manager.getRepository(Telemetry).findOne({
        where: {
          vehicleId: routeRun.vehicleId,
          vehicle: { organizationId: req.apiKey.organizationId },
          timestamp: Between(
            new Date(Math.max(startedAt, now.getTime() - TRACKING_LOCATION_MAX_AGE_MS)), now,
          ),
        },
        order: { timestamp: 'DESC' },
      });
      return { routeRun, latestTelemetry };
    });
  }

  @Get('exceptions')
  async listExceptions(@Req() req: ApiKeyRequest) {
    this.requireScope(req, 'exceptions:read');
    return {
      exceptions: await this.exceptions.find({
        where: { organizationId: req.apiKey.organizationId },
        order: { createdAt: 'DESC' },
        take: 250,
      }),
    };
  }
}
