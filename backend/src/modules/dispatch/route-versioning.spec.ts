import { ConfigService } from '@nestjs/config';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { DispatchService } from './dispatch.service';
import { RouteStatus, RouteWorkflowStatus } from './entities/route.entity';
import { DispatchEventsService } from './services/dispatch-events.service';
import { DispatchOptimizerStateService } from './services/dispatch-optimizer-state.service';
import { DispatchPresentationService } from './services/dispatch-presentation.service';
import { RouteVersioningService } from './services/route-versioning.service';
import { Route } from './entities/route.entity';
import { RouteVersion } from './entities/route-version.entity';
import { RouteRunStop } from './entities/route-run-stop.entity';
import { DispatchEvent } from './entities/dispatch-event.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Shift } from '../drivers/entities/shift.entity';
import { Job } from '../jobs/entities/job.entity';
import { RerouteRequest } from './entities/reroute-request.entity';

function createQueryBuilder() {
  return {
    delete: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue(undefined),
  };
}

describe('DispatchService route versioning', () => {
  const verifiedRouteData = {
    cargoInputs: testCargoInputs(['job-1', 'job-2'], 'org-1'),
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };

  function createServiceHarness() {
    const route = {
      id: 'route-1',
      organizationId: 'org-1',
      vehicleId: 'vehicle-1',
      driverId: 'driver-1',
      jobIds: ['job-1', 'job-2'],
      routeData: { ...verifiedRouteData },
      polyline: { type: 'LineString', coordinates: [[-94, 39], [-94.1, 39.1]] },
      notes: 'Original plan',
      plannedStart: new Date('2026-04-10T08:00:00.000Z'),
      status: RouteStatus.PLANNED,
      workflowStatus: RouteWorkflowStatus.PLANNED,
      totalDistanceKm: 42,
      totalDurationMinutes: 88,
      jobCount: 2,
    };

    const routeRepository = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(route),
      create: jest.fn((value) => value),
      createQueryBuilder: jest.fn(() => ({
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(route),
      })),
      save: jest.fn().mockImplementation(async (value) => value),
    };
    const vehicleRepository = {
      findOne: jest.fn().mockResolvedValue({ id: 'vehicle-1' }),
      find: jest.fn().mockResolvedValue([{ id: 'vehicle-1' }]),
      findByIds: jest.fn().mockResolvedValue([{ id: 'vehicle-1' }]),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const driverRepository = {
      findOne: jest.fn().mockResolvedValue({ id: 'driver-1' }),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const jobRepository = {
      findByIds: jest.fn().mockResolvedValue([{ id: 'job-1', status: 'pending' }]),
      find: jest.fn(async ({ where }: any) => where.id._value.map((id: string) => confirmedTestJob(id, 'org-1'))),
      createQueryBuilder: jest.fn().mockImplementation(() => {
        let jobIds: string[] = [];
        const query: any = {
          update: jest.fn().mockReturnThis(),
          set: jest.fn().mockReturnThis(),
          where: jest.fn((_sql: string, params?: { jobIds?: string[] }) => {
            if (params?.jobIds) jobIds = params.jobIds;
            return query;
          }),
          andWhere: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          setLock: jest.fn().mockReturnThis(),
          getMany: jest.fn(async () => jobIds.map((id) => confirmedTestJob(id, 'org-1', { assignedRouteId: null }))),
          execute: jest.fn().mockResolvedValue({ affected: 2 }),
        };
        return query;
      }),
    };
    const routeVersionRepository = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((value) => ({
        id: value.id || 'version-1',
        createdAt: new Date('2026-04-10T00:00:00.000Z'),
        updatedAt: new Date('2026-04-10T00:00:00.000Z'),
        ...value,
      })),
      save: jest.fn().mockImplementation(async (value) => value),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const dispatchEventRepository = {
      create: jest.fn((value) => value),
      save: jest.fn().mockImplementation(async (value) => value),
      createQueryBuilder: jest.fn().mockReturnValue(createQueryBuilder()),
      find: jest.fn().mockResolvedValue([]),
    };
    const transactionalRepositories = new Map<any, any>([
      [Organization, { findOne: jest.fn().mockResolvedValue({ id: 'org-1' }) }],
      [OrganizationServiceAccess, { findOne: jest.fn().mockResolvedValue(null) }],
      [Route, routeRepository],
      [RouteVersion, routeVersionRepository],
      [RouteRunStop, { find: jest.fn(async () => []) }],
      [Shift, { find: jest.fn(async () => []) }],
      [DispatchEvent, dispatchEventRepository],
      [Vehicle, vehicleRepository],
      [Driver, driverRepository],
      [Job, jobRepository],
      [RerouteRequest, { findOne: jest.fn().mockResolvedValue(null) }],
    ]);
    (routeRepository as any).manager = {
      transaction: jest.fn(async (callback: (manager: any) => Promise<unknown>) => callback({
        getRepository: (entity: any) => transactionalRepositories.get(entity),
      })),
    };
    const configService = {
      get: jest.fn((key: string, fallback?: string) => {
        if (key === 'ROUTING_SERVICE_URL') return 'http://routing-service.test';
        if (key === 'DISPATCH_EVENT_RETENTION_DAYS') return '30';
        return fallback;
      }),
    } as unknown as ConfigService;

    const dispatchEvents = new DispatchEventsService(
      dispatchEventRepository as any,
      configService,
    );
    const routePresentation = new DispatchPresentationService();
    const routeVersioning = new RouteVersioningService(
      routeRepository as any,
      routeVersionRepository as any,
      dispatchEvents,
      routePresentation,
    );
    const optimizerState = new DispatchOptimizerStateService(
      dispatchEventRepository as any,
      dispatchEvents,
    );
    const dispatchGateway = { emitRouteCreated: jest.fn(), emitRouteUpdated: jest.fn() };
    const optimizationJobs = { create: jest.fn(() => ({ id: 'optimization-1' })), update: jest.fn() };

    const service = new DispatchService(
      routeRepository as any,
      vehicleRepository as any,
      driverRepository as any,
      jobRepository as any,
      {} as any,
      dispatchEventRepository as any,
      routeVersionRepository as any,
      { post: jest.fn() } as any,
      configService,
      dispatchGateway as any,
      { ...optimizationJobs, list: jest.fn() } as any,
      dispatchEvents,
      routePresentation,
      routeVersioning,
      optimizerState,
    );

    return {
      service,
      routeVersioning,
      dispatchGateway,
      optimizationJobs,
      route,
      routeRepository,
      vehicleRepository,
      driverRepository,
      jobRepository,
      routeVersionRepository,
      dispatchEventRepository,
    };
  }

  it('backfills a published route version when an existing route has no versions', async () => {
    const harness = createServiceHarness();
    harness.routeVersionRepository.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    harness.routeVersionRepository.find.mockResolvedValueOnce([
      {
        id: 'version-1',
        routeId: 'route-1',
        versionNumber: 1,
        status: 'PUBLISHED',
        snapshot: {},
        publishedAt: new Date('2026-04-10T08:30:00.000Z'),
      },
    ]);

    const versions = await harness.service.listRouteVersions('route-1');

    expect(versions).toHaveLength(1);
    expect(harness.routeVersionRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        routeId: 'route-1',
        versionNumber: 1,
        status: 'PUBLISHED',
      }),
    );
    expect(harness.routeRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        routeData: expect.objectContaining({
          route_version: expect.objectContaining({
            versionNumber: 1,
            status: 'PUBLISHED',
          }),
        }),
      }),
    );
    expect(harness.dispatchEventRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'ROUTE_VERSION_BACKFILLED',
        aggregateType: 'ROUTE_VERSION',
      }),
    );
  });

  it('backfills legacy cargo without manufacturing a published version', async () => {
    const harness = createServiceHarness();
    harness.jobRepository.find.mockResolvedValue([{id: 'job-1'}, {id: 'job-2'}]);
    await harness.service.listRouteVersions('route-1');
    expect(harness.routeVersionRepository.save).toHaveBeenCalledWith(expect.objectContaining({ status: 'DRAFT', publishedAt: null }));
  });

  it('creates a draft route version snapshot and inserts an audit event', async () => {
    const harness = createServiceHarness();
    harness.routeVersionRepository.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'version-1',
        routeId: 'route-1',
        versionNumber: 1,
        status: 'PUBLISHED',
      });

    const version = await harness.service.createRouteVersionSnapshot('route-1', {
      userId: 'user-1',
      email: 'dispatcher@example.com',
      roles: ['DISPATCHER'],
    });

    expect(version.status).toBe('DRAFT');
    expect(version.versionNumber).toBe(2);
    expect(harness.routeVersionRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        routeId: 'route-1',
        status: 'DRAFT',
        createdByUserId: 'user-1',
      }),
    );
    expect(harness.dispatchEventRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        aggregateType: 'ROUTE_VERSION',
        eventType: 'ROUTE_VERSION_CREATED',
        actorUserId: 'user-1',
      }),
    );
  });

  it('publishes an approved version, updates the route, and inserts an audit event', async () => {
    const harness = createServiceHarness();
    const approvedVersion = {
      id: 'version-2',
      routeId: 'route-1',
      versionNumber: 2,
      status: 'APPROVED',
      snapshot: {
        route: {
          jobIds: ['job-2', 'job-1'],
          totalDistanceKm: 39,
          totalDurationMinutes: 81,
        },
        driverId: 'driver-2',
        vehicleId: harness.route.vehicleId,
        notes: 'Approved dispatch note',
        plannedStart: '2026-04-11T08:00:00.000Z',
        routeData: { ...verifiedRouteData, route: [{ job_id: 'job-2' }, { job_id: 'job-1' }] },
        polyline: { type: 'LineString', coordinates: [[-94, 39], [-94.3, 39.3]] },
      },
    };

    harness.routeVersionRepository.findOne.mockResolvedValue(approvedVersion);

    const version = await harness.service.publishRouteVersion('route-1', 'version-2', {
      userId: 'admin-1',
      email: 'admin@example.com',
      roles: ['ADMIN'],
    });

    expect(version.status).toBe('PUBLISHED');
    expect(harness.routeVersionRepository.update).toHaveBeenCalledWith(
      { routeId: 'route-1', organizationId: 'org-1', status: 'PUBLISHED' },
      { status: 'SUPERSEDED' },
    );
    expect(harness.routeRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        driverId: 'driver-2',
        notes: 'Approved dispatch note',
        plannedStart: new Date('2026-04-11T08:00:00.000Z'),
        jobIds: ['job-2', 'job-1'],
        routeData: expect.objectContaining({
          route_version: expect.objectContaining({
            versionId: 'version-2',
            versionNumber: 2,
            status: 'PUBLISHED',
            lastPublishedVersionId: 'version-2',
            lastPublishedVersionNumber: 2,
            publishedAt: expect.any(String),
          }),
        }),
      }),
    );
    expect(harness.dispatchEventRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        aggregateType: 'ROUTE_VERSION',
        eventType: 'ROUTE_VERSION_PUBLISHED',
        actorUserId: 'admin-1',
      }),
    );
  });

  it.each(['vehicle-2', null, undefined])('rejects an approved snapshot without a matching truck (%s)', async vehicleId => {
    const harness = createServiceHarness();
    const original = structuredClone(harness.route);
    harness.routeVersionRepository.findOne.mockResolvedValue({
      id: 'version-old-truck', routeId: harness.route.id, versionNumber: 2, status: 'APPROVED',
      snapshot: { vehicleId, route: { jobIds: harness.route.jobIds }, routeData: verifiedRouteData },
    });

    await expect(harness.service.publishRouteVersion(harness.route.id, 'version-old-truck'))
      .rejects.toMatchObject({ response: { code: 'ROUTE_VEHICLE_REQUIRES_REOPTIMIZATION' } });
    expect(harness.route).toEqual(original);
    expect(harness.routeVersionRepository.update).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.dispatchEventRepository.save).not.toHaveBeenCalled();
    expect(harness.dispatchGateway.emitRouteUpdated).not.toHaveBeenCalled();
  });

  it('forks a draft version before mutating a published route', async () => {
    const harness = createServiceHarness();
    const publishedVersion = {
      id: 'version-1',
      routeId: 'route-1',
      versionNumber: 1,
      status: 'PUBLISHED',
      snapshot: {},
      publishedAt: new Date('2026-04-10T08:30:00.000Z'),
    };

    harness.routeVersionRepository.findOne
      .mockResolvedValueOnce(publishedVersion)
      .mockResolvedValueOnce(publishedVersion);

    const updatedRoute = await harness.service.assignDriver('route-1', 'driver-9', {
      userId: 'dispatcher-1',
      email: 'dispatcher@example.com',
      roles: ['DISPATCHER'],
    });

    expect(updatedRoute.driverId).toBe('driver-9');
    expect(harness.routeVersionRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        routeId: 'route-1',
        versionNumber: 2,
        status: 'DRAFT',
        createdByUserId: 'dispatcher-1',
      }),
    );
    expect(harness.routeRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        routeData: expect.objectContaining({
          route_version: expect.objectContaining({
            versionNumber: 2,
            status: 'DRAFT',
            lastPublishedVersionNumber: 1,
          }),
        }),
      }),
    );
    expect(harness.dispatchEventRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'ROUTE_DRAFT_FORKED_FROM_PUBLISHED',
        aggregateType: 'ROUTE_VERSION',
        actorUserId: 'dispatcher-1',
      }),
    );
  });

  it('keeps a generic route edit in a draft until it is published', async () => {
    const harness = createServiceHarness();
    const publishedVersion = {
      id: 'published-version', routeId: 'route-1', versionNumber: 1,
      status: 'PUBLISHED', snapshot: {}, publishedAt: new Date('2026-04-10T08:30:00.000Z'),
    };
    harness.route.routeData = {
      ...verifiedRouteData,
      route_version: { versionId: publishedVersion.id, versionNumber: 1, status: 'PUBLISHED' },
    };
    harness.routeVersionRepository.findOne.mockResolvedValue(publishedVersion);

    const result = await harness.service.update('route-1', {
      notes: 'Draft-only note', plannedStart: '2026-04-11T08:00:00.000Z',
    }, { userId: 'dispatcher-1', roles: ['DISPATCHER'] });

    expect(result.notes).toBe('Original plan');
    expect(result.plannedStart).toEqual(new Date('2026-04-10T08:00:00.000Z'));
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.routeVersionRepository.save).toHaveBeenCalledWith(expect.objectContaining({
      status: 'DRAFT',
      snapshot: expect.objectContaining({
        notes: 'Draft-only note', plannedStart: '2026-04-11T08:00:00.000Z',
      }),
    }));
  });

  it('rejects a stale approved version after a newer draft exists', async () => {
    const harness = createServiceHarness();
    harness.routeVersionRepository.findOne
      .mockResolvedValueOnce({
        id: 'old-approved', routeId: 'route-1', status: 'APPROVED',
        snapshot: { route: { jobIds: ['job-1', 'job-2'] }, routeData: verifiedRouteData },
      })
      .mockResolvedValueOnce({ id: 'new-draft', versionNumber: 3, status: 'DRAFT' });

    await expect(harness.service.publishRouteVersion('route-1', 'old-approved'))
      .rejects.toThrow('ROUTE_VERSION_NOT_LATEST');
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.routeVersionRepository.update).not.toHaveBeenCalled();
  });

  it('does not promote or mix route status through the generic draft edit path', async () => {
    const harness = createServiceHarness();
    await expect(harness.service.update('route-1', { status: RouteStatus.ASSIGNED }))
      .rejects.toThrow('ROUTE_STATUS_REQUIRES_WORKFLOW');
    await expect(harness.service.update('route-1', {
      status: RouteStatus.IN_PROGRESS, notes: 'Ignored change',
    })).rejects.toThrow('ROUTE_STATUS_AND_DRAFT_EDIT_MIXED');
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.routeVersionRepository.save).not.toHaveBeenCalled();
  });

  it('stages clearing a planned start as null rather than the Unix epoch', async () => {
    const harness = createServiceHarness();
    const published = {
      id: 'published-version', routeId: 'route-1', versionNumber: 1,
      status: 'PUBLISHED', snapshot: {}, publishedAt: new Date('2026-04-10T08:30:00.000Z'),
    };
    harness.route.routeData = {
      ...verifiedRouteData,
      route_version: { versionId: published.id, versionNumber: 1, status: 'PUBLISHED' },
    };
    harness.routeVersionRepository.findOne.mockResolvedValue(published);
    await harness.service.update('route-1', { plannedStart: null } as any);
    expect(harness.routeVersionRepository.save).toHaveBeenCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({ plannedStart: null }),
    }));
    expect(harness.route.plannedStart).toEqual(new Date('2026-04-10T08:00:00.000Z'));
  });

  it('blocks explicitly degraded routes from driver assignment before side effects', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = {
      data_quality: 'simulated',
      optimization_status: 'degraded',
      is_fallback: true,
    };

    await expect(harness.service.assignDriver('route-1', 'driver-9')).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );

    expect(harness.driverRepository.update).not.toHaveBeenCalled();
    expect(harness.vehicleRepository.update).not.toHaveBeenCalled();
    expect(harness.jobRepository.createQueryBuilder).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('blocks explicitly degraded routes from starting before vehicle/job/route writes', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = {
      data_quality: 'degraded',
      optimization_status: 'degraded',
      planner_diagnostics: { provenance: { matrix_mode: 'estimated', fallback_used: true } },
    };

    await expect(harness.service.startRoute('route-1')).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );

    expect(harness.vehicleRepository.update).not.toHaveBeenCalled();
    expect(harness.jobRepository.createQueryBuilder).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('blocks the generic update API from promoting an explicitly degraded route', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = { data_quality: 'degraded', is_fallback: true };

    await expect(harness.service.update('route-1', { status: RouteStatus.ASSIGNED } as any)).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );

    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.jobRepository.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('rejects estimated or missing road-network proof at the production route-output gate', () => {
    const harness = createServiceHarness();
    const gate = (harness.service as any).rejectUnverifiedOptimizerOutput.bind(harness.service);
    const liveRoadResult = {
      data_quality: 'live',
      optimization_status: 'optimized',
      is_fallback: false,
      planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
    };

    expect(() => gate(liveRoadResult)).not.toThrow();
    expect(() => gate({
      ...liveRoadResult,
      data_quality: 'simulated',
      planner_diagnostics: { provenance: { matrix_mode: 'estimated', fallback_used: true } },
    })).toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
    expect(() => gate({
      data_quality: 'live',
      optimization_status: 'optimized',
      is_fallback: false,
      planner_diagnostics: {},
    })).toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
  });

  it('does not backfill a published version for a fallback route', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = { data_quality: 'simulated', is_fallback: true };

    await expect(harness.routeVersioning.seedPublishedRouteVersion(harness.route as any)).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );

    expect(harness.routeVersionRepository.findOne).not.toHaveBeenCalled();
    expect(harness.routeVersionRepository.save).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('does not backfill a published version for explicit estimated planning provenance', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = {
      optimizer_provenance: { type: 'OPTIMIZER_PROVENANCE', matrixMode: 'estimated', fallbackUsed: true },
    };

    await expect(harness.routeVersioning.ensureRouteVersionBackfill(harness.route as any)).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );
    expect(harness.routeVersionRepository.save).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('shows legacy route version history without silently publishing missing provenance', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = {};
    harness.routeVersionRepository.find.mockResolvedValueOnce([]);

    await expect(harness.service.listRouteVersions('route-1')).resolves.toEqual([]);
    expect(harness.routeVersionRepository.save).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.dispatchEventRepository.save).not.toHaveBeenCalled();
  });

  it('allows an unverified legacy route to be captured as a draft, not published', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = {};
    harness.routeVersionRepository.findOne.mockResolvedValue(null);

    const version = await harness.service.createRouteVersionSnapshot('route-1');

    expect(version.status).toBe('DRAFT');
    expect(harness.routeVersionRepository.save).toHaveBeenCalledTimes(1);
    expect(harness.routeVersionRepository.save).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'PUBLISHED' }),
    );
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('blocks legacy routes with missing provenance from assignment and start before writes', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = {};

    await expect(harness.service.assignDriver('route-1', 'driver-1')).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );
    await expect(harness.service.startRoute('route-1')).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );
    expect(harness.driverRepository.update).not.toHaveBeenCalled();
    expect(harness.vehicleRepository.update).not.toHaveBeenCalled();
    expect(harness.jobRepository.createQueryBuilder).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('does not publish an approved legacy snapshot with missing provenance', async () => {
    const harness = createServiceHarness();
    harness.route.routeData = {};
    harness.routeVersionRepository.findOne.mockResolvedValue({
      id: 'version-legacy', routeId: 'route-1', status: 'APPROVED',
      snapshot: { route: { jobIds: ['job-1'] }, routeData: {} },
    });

    await expect(harness.service.publishRouteVersion('route-1', 'version-legacy')).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );
    expect(harness.routeVersionRepository.update).not.toHaveBeenCalled();
    expect(harness.routeVersionRepository.save).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('rejects publishing an approved version whose snapshot is simulated before superseding versions', async () => {
    const harness = createServiceHarness();
    harness.routeVersionRepository.findOne.mockResolvedValue({
      id: 'version-degraded',
      routeId: 'route-1',
      status: 'APPROVED',
      snapshot: {
        route: { jobIds: ['job-1'] },
        routeData: { data_quality: 'simulated', is_fallback: true },
      },
    });

    await expect(harness.service.publishRouteVersion('route-1', 'version-degraded')).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );

    expect(harness.routeVersionRepository.update).not.toHaveBeenCalled();
    expect(harness.routeVersionRepository.save).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
  });

  it('rejects fallback output from direct single-route creation before route/job persistence', async () => {
    const harness = createServiceHarness();
    (harness.service as any).callRoutingService = jest.fn().mockResolvedValue({
      success: true,
      route: [{ job_id: 'job-1' }],
      total_distance_km: 10,
      total_duration_minutes: 30,
      num_jobs: 1,
      data_quality: 'simulated',
      optimization_status: 'degraded',
      is_fallback: true,
      planner_diagnostics: { provenance: { matrix_mode: 'estimated', fallback_used: true } },
    });

    await expect(harness.service.create({ vehicleId: 'vehicle-1', jobIds: ['job-1'] } as any)).rejects.toThrow(
      'ROUTE_QUALITY_NOT_DISPATCHABLE',
    );

    expect(harness.routeRepository.create).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.jobRepository.createQueryBuilder).not.toHaveBeenCalled();
    expect(harness.dispatchGateway.emitRouteCreated).not.toHaveBeenCalled();
  });

  it('rejects fallback output from direct global route creation before route/job persistence', async () => {
    const harness = createServiceHarness();
    (harness.service as any).callGlobalRoutingService = jest.fn().mockResolvedValue({
      success: true,
      routes: {
        'vehicle-1': {
          route: [{ job_id: 'job-1' }],
          total_distance_km: 10,
          total_duration_minutes: 30,
          num_jobs: 1,
          data_quality: 'simulated',
          optimization_status: 'degraded',
          planner_diagnostics: { provenance: { matrix_mode: 'estimated', fallback_used: true } },
        },
      },
      data_quality: 'simulated',
      optimization_status: 'degraded',
      is_fallback: true,
      planner_diagnostics: { provenance: { matrix_mode: 'estimated', fallback_used: true } },
    });

    await expect(harness.service.createGlobalRoutes({
      vehicleIds: ['vehicle-1'],
      jobIds: ['job-1'],
    })).rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');

    expect(harness.routeRepository.create).not.toHaveBeenCalled();
    expect(harness.routeRepository.save).not.toHaveBeenCalled();
    expect(harness.jobRepository.createQueryBuilder).not.toHaveBeenCalled();
    expect(harness.dispatchGateway.emitRouteCreated).not.toHaveBeenCalled();
  });
});
