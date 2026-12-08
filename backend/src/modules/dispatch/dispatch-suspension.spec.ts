import { DispatchService } from './dispatch.service';
import { Route } from './entities/route.entity';
import { Job, JobStatus } from '../jobs/entities/job.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

describe('route creation under manual service suspension', () => {
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const jobId = '22222222-2222-4222-8222-222222222222';
  const verifiedRoute = {
    id: '33333333-3333-4333-8333-333333333333', organizationId,
    jobIds: [jobId], routeData: {
      data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
      planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
    },
  } as Route;

  it('rejects a suspended tenant before claiming jobs, publishing a version, or saving a route', async () => {
    const jobRead = jest.fn().mockResolvedValue([{
      id: jobId, organizationId, status: JobStatus.PENDING, assignedRouteId: null,
    }]);
    const jobUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    const jobQuery = {
      where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(),
      getMany: jobRead, update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(),
      execute: jobUpdate,
    };
    const routeSave = jest.fn().mockResolvedValue(verifiedRoute);
    const manager = { getRepository: jest.fn((entity) => {
      if (entity === Organization) return { findOne: jest.fn().mockResolvedValue({ id: organizationId }) };
      if (entity === OrganizationServiceAccess) return { findOne: jest.fn().mockResolvedValue({ status: 'suspended' }) };
      if (entity === Job) return { createQueryBuilder: jest.fn().mockReturnValue(jobQuery) };
      if (entity === Route) return { save: routeSave };
      throw new Error('Unexpected repository');
    }) };
    const service = Object.assign(Object.create(DispatchService.prototype), {
      routeRepository: { manager: { transaction: (operation: (manager: unknown) => Promise<unknown>) => operation(manager) } },
      seedPublishedRouteVersion: jest.fn().mockResolvedValue(undefined),
    }) as DispatchService;

    await expect((service as any).persistOptimizedRoutes([verifiedRoute], organizationId))
      .rejects.toThrow('Customer service is unavailable');
    expect(jobRead).not.toHaveBeenCalled();
    expect(routeSave).not.toHaveBeenCalled();
    expect(jobUpdate).not.toHaveBeenCalled();
    expect((service as any).seedPublishedRouteVersion).not.toHaveBeenCalled();
  });
});
