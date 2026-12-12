import { describe, expect, it, vi } from 'vitest';
import type { Job as BullJob } from 'bull';
import type { Repository } from 'typeorm';
import { JobsProcessor } from './jobs.processor';
import { makeCargoConfirmation } from './cargo-confirmation';
import { Job as JobEntity, JobStatus } from './entities/job.entity';
import { Route, RouteStatus } from '../dispatch/entities/route.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

function fixture(organizationId?: string) {
  const queuedJob = {
    id: '11111111-1111-4111-8111-111111111111', organizationId, status: JobStatus.UNSCHEDULED,
  } as JobEntity;
  queuedJob.routingRequirements = { load: { palletCount: 1, palletLengthIn: 36, palletWidthIn: 32,
    palletHeightIn: 18, palletWeightLb: 70, stackable: false } };
  if (organizationId) queuedJob.cargoConfirmation = makeCargoConfirmation(queuedJob, 'synthetic-dispatcher', 'measured');
  const jobs = { findOne: vi.fn(async () => queuedJob), save: vi.fn(async (job: JobEntity) => job) };
  const routes = { find: vi.fn(async () => [] as Route[]),
    findOne: vi.fn(async () => null as Route | null),
    save: vi.fn(async (route: Route) => route) };
  const organizations = { findOne: vi.fn(async () => organizationId ? { id: organizationId } : null) };
  const serviceAccess = { findOne: vi.fn(async () => null) };
  Object.assign(jobs, { manager: { transaction: vi.fn(async (operation: (manager: {
    getRepository: (entity: typeof JobEntity | typeof Route | typeof Organization | typeof OrganizationServiceAccess) =>
      typeof jobs | typeof routes | typeof organizations | typeof serviceAccess;
  }) => Promise<unknown>) => operation({ getRepository: (entity) =>
    entity === JobEntity ? jobs : entity === Route ? routes :
      entity === Organization ? organizations : serviceAccess })) } });
  const processor = new JobsProcessor(jobs as unknown as Repository<JobEntity>);
  const queueJob = { data: { jobId: queuedJob.id } } as BullJob;
  return { processor, queueJob, queuedJob, jobs, routes, organizations, serviceAccess };
}

describe('queued route assignment tenant boundary', () => {
  it('keeps a measured but unconfirmed job open without reading or mutating routes', async () => {
    const { processor, queueJob, queuedJob, jobs, routes } = fixture('org-a');
    queuedJob.cargoConfirmation = null;
    await expect(processor.handleRouteAssignment(queueJob)).resolves.toMatchObject({ success: false, reason: 'cargo-confirmation-required' });
    expect(routes.find).not.toHaveBeenCalled();
    expect(routes.save).not.toHaveBeenCalled();
    expect(jobs.save).not.toHaveBeenCalled();
  });
  const verifiedRouteData = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };
  it.each([
    ['missing payload', null],
    ['missing job ID', {}],
    ['empty job ID', { jobId: ' ' }],
    ['malformed job ID', { jobId: 'not-a-uuid' }],
    ['numeric job ID', { jobId: 42 }],
  ])('rejects %s before any database access', async (_label, data) => {
    const { processor, jobs, routes } = fixture('org-a');
    const invalidQueueJob = { data } as BullJob;

    await expect(processor.handleRouteAssignment(invalidQueueJob))
      .rejects.toThrow('Queued job ID is invalid');
    expect(jobs.findOne).not.toHaveBeenCalled();
    expect(routes.find).not.toHaveBeenCalled();
  });

  it('rejects an organization-less job before reading or changing any route', async () => {
    const { processor, queueJob, jobs, routes } = fixture();

    await expect(processor.handleRouteAssignment(queueJob))
      .rejects.toThrow('Queued job has no organization');
    expect(routes.find).not.toHaveBeenCalled();
    expect(routes.save).not.toHaveBeenCalled();
    expect(jobs.save).not.toHaveBeenCalled();
  });

  it('queries only the job organization and assigns an eligible route in that organization', async () => {
    const { processor, queueJob, queuedJob, jobs, routes } = fixture('org-a');
    const route = { id: 'route-a', organizationId: 'org-a', status: RouteStatus.PLANNED,
      jobIds: [queuedJob.id], jobCount: 0, routeData: { ...verifiedRouteData,
        cargoInputs:{ [queuedJob.id]:queuedJob.cargoConfirmation!.fingerprint } } } as Route;
    routes.find.mockResolvedValue([route]);
    routes.findOne.mockResolvedValue(route);

    await expect(processor.handleRouteAssignment(queueJob)).resolves.toMatchObject({
      success: true, jobId: queuedJob.id, routeId: 'route-a',
    });
    expect(routes.find).toHaveBeenCalledWith({
      where: { organizationId: 'org-a' }, order: { createdAt: 'ASC' },
    });
    expect(jobs.findOne).toHaveBeenCalledWith({
      where: { id: queuedJob.id }, lock: { mode: 'pessimistic_write' },
    });
    expect(routes.findOne).toHaveBeenCalledWith({
      where: { id: route.id, organizationId: 'org-a' }, lock: { mode: 'pessimistic_write' },
    });
    expect(routes.save).toHaveBeenCalledWith(expect.objectContaining({ jobIds: [queuedJob.id] }));
    expect(jobs.save).toHaveBeenCalledWith(expect.objectContaining({
      id: queuedJob.id, assignedRouteId: 'route-a', status: JobStatus.SCHEDULED,
    }));
  });

  it('does not assign a queued job to an unverified legacy route', async () => {
    const { processor, queueJob, jobs, routes } = fixture('org-a');
    const legacyRoute = { id: 'route-legacy', organizationId: 'org-a', status: RouteStatus.PLANNED,
      jobIds: [] as string[], jobCount: 0, routeData: {} } as Route;
    routes.find.mockResolvedValue([legacyRoute]);
    routes.findOne.mockResolvedValue(legacyRoute);

    await expect(processor.handleRouteAssignment(queueJob)).resolves.toMatchObject({
      success: false, reason: 'no-open-route-available',
    });
    expect(routes.save).not.toHaveBeenCalled();
    expect(jobs.save).not.toHaveBeenCalled();
  });

  it('rechecks optimizer evidence after locking the candidate route', async () => {
    const { processor, queueJob, queuedJob, jobs, routes } = fixture('org-a');
    routes.find.mockResolvedValue([{ id: 'route-a', organizationId: 'org-a', status: RouteStatus.PLANNED,
      jobIds: [queuedJob.id], routeData: { ...verifiedRouteData,cargoInputs:{[queuedJob.id]:queuedJob.cargoConfirmation!.fingerprint} } } as Route]);
    routes.findOne.mockResolvedValue({ id: 'route-a', organizationId: 'org-a', status: RouteStatus.PLANNED,
      jobIds: [], routeData: {} } as Route);

    await expect(processor.handleRouteAssignment(queueJob)).resolves.toMatchObject({
      success: false, reason: 'no-open-route-available',
    });
    expect(routes.save).not.toHaveBeenCalled();
    expect(jobs.save).not.toHaveBeenCalled();
  });

  it('does not assign a route from another organization even if a route read returns it', async () => {
    const { processor, queueJob, jobs, routes } = fixture('org-a');
    routes.find.mockResolvedValue([{ id: 'route-b', organizationId: 'org-b',
      status: RouteStatus.PLANNED, jobIds: [] } as Route]);

    await expect(processor.handleRouteAssignment(queueJob)).resolves.toMatchObject({
      success: false, reason: 'no-open-route-available',
    });
    expect(routes.save).not.toHaveBeenCalled();
    expect(jobs.save).not.toHaveBeenCalled();
  });

  it('never appends new cargo to a road-verified route which did not solve that load', async () => {
    const { processor, queueJob, jobs, routes } = fixture('org-a');
    routes.find.mockResolvedValue([{id:'route-a',organizationId:'org-a',status:RouteStatus.PLANNED,
      jobIds:[],routeData:verifiedRouteData} as Route]);
    await expect(processor.handleRouteAssignment(queueJob)).resolves.toMatchObject({success:false});
    expect(routes.save).not.toHaveBeenCalled(); expect(jobs.save).not.toHaveBeenCalled();
  });
});
