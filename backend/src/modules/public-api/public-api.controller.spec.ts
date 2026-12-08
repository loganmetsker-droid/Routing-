import { PublicApiController } from './public-api.controller';
import { Route } from '../dispatch/entities/route.entity';
import { Telemetry } from '../tracking/entities/telemetry.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

describe('PublicApiController', () => {
  function createRepo(initial: any[] = []) {
    return {
      find: vi.fn(async ({ where }: any = {}) =>
        initial.filter((item) =>
          !where
            ? true
            : Object.entries(where).every(([key, value]) => item[key] === value),
        ),
      ),
      findOne: vi.fn(async ({ where }: any = {}) =>
        initial.find((item) =>
          !where
            ? true
            : Object.entries(where).every(([key, value]) => item[key] === value),
        ) || null,
      ),
      findOneOrFail: vi.fn(async ({ where }: any = {}) => {
        const item =
          initial.find((candidate) =>
            Object.entries(where).every(([key, value]) => candidate[key] === value),
          ) || null;
        if (!item) {
          throw new Error('not found');
        }
        return item;
      }),
    } as any;
  }

  function trackingController(routes: any, telemetry: any) {
    const organizations = createRepo([{ id: 'org-1' }, { id: 'org-2' }]);
    routes.manager = { transaction: (read: any) => read({ getRepository: (entity: any) => {
      if (entity === Organization) return organizations;
      if (entity === OrganizationServiceAccess) return { findOneBy: vi.fn(async () => null) };
      if (entity === Route) return routes;
      if (entity === Telemetry) return telemetry;
      throw new Error('Unexpected location-read repository');
    } }) };
    return new PublicApiController(createRepo(), createRepo(), createRepo(), createRepo(),
      routes, createRepo(), createRepo(), createRepo(), telemetry);
  }

  it('masks job access codes and encryption envelopes in integration list and detail', async () => {
    const source = { id: 'job-1', organizationId: 'org-1', routingRequirements: {
      site: { accessCode: 'synthetic-door-code', accessCodeEncrypted: { ciphertext: 'synthetic-envelope' }, accessNotes: 'Ring bell' },
    } };
    const controller = new PublicApiController(createRepo([source]), createRepo(), createRepo(), createRepo(),
      createRepo(), createRepo(), createRepo(), createRepo(), createRepo());
    const actor = { apiKey: { organizationId: 'org-1', scopes: ['jobs:read'] } };
    const responses = [await controller.listJobs(actor), await controller.jobDetail(actor, source.id)];
    for (const result of responses) {
      expect(JSON.stringify(result)).not.toContain('synthetic-door-code');
      expect(JSON.stringify(result)).not.toContain('synthetic-envelope');
      expect(JSON.stringify(result)).toContain('accessCodeConfigured');
      expect(JSON.stringify(result)).toContain('Ring bell');
    }
    expect(source.routingRequirements.site.accessCode).toBe('synthetic-door-code');
    await expect(controller.listJobs({ apiKey: { organizationId: 'org-1', scopes: [] } })).rejects.toThrow('missing required scope');
    await expect(controller.jobDetail({ apiKey: { organizationId: 'org-2', scopes: ['jobs:read'] } }, source.id)).rejects.toThrow('not found');
  });

  it('scopes public API route tracking telemetry through the route organization', async () => {
    const startedAt = new Date(Date.now() - 60_000);
    const telemetry = {
      findOne: vi.fn(async ({ where }: any) => {
        if (
          where.vehicleId === 'vehicle-1' &&
          where.vehicle?.organizationId === 'org-1' &&
          where.timestamp?._type === 'between'
        ) {
          return {
            id: 'telemetry-1',
            vehicleId: 'vehicle-1',
            vehicle: { organizationId: 'org-1' },
            timestamp: new Date('2026-05-06T12:00:00.000Z'),
          };
        }
        return null;
      }),
    } as any;

    const controller = trackingController(createRepo([{ id: 'route-1', organizationId: 'org-1',
      vehicleId: 'vehicle-1', status: 'in_progress', workflowStatus: 'in_progress', actualStart: startedAt }]),
      telemetry);

    const response = await controller.routeRunTracking(
      { apiKey: { organizationId: 'org-1', scopes: ['route-runs:read'] } },
      'route-1',
    );

    expect(response.latestTelemetry?.id).toBe('telemetry-1');
    expect(telemetry.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          vehicleId: 'vehicle-1',
          vehicle: { organizationId: 'org-1' },
          timestamp: expect.objectContaining({ _type: 'between' }),
        },
      }),
    );
    const query = telemetry.findOne.mock.calls[0][0];
    expect(query.where.timestamp._value[0].getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(query.where.timestamp._value[1].getTime()).toBeLessThanOrEqual(Date.now());
    expect(query.relations).toBeUndefined();
  });

  it.each([
    ['completed', 'completed', true],
    ['cancelled', 'cancelled', false],
    ['in_progress', 'completed', true],
    ['in_progress', 'in_progress', true],
  ])('does not expose later telemetry for a non-live route (%s/%s)', async (status, workflowStatus, completed) => {
    const routeRun = {
      id: 'route-1', organizationId: 'org-1', vehicleId: 'vehicle-1',
      status, workflowStatus, actualStart: new Date(Date.now() - 60_000),
      completedAt: completed ? new Date(Date.now() - 30_000) : null,
    };
    const telemetry = { findOne: vi.fn(async () => ({ id: 'later-journey-gps' })) } as any;
    const controller = trackingController(createRepo([routeRun]), telemetry);
    const response = await controller.routeRunTracking(
      { apiKey: { organizationId: 'org-1', scopes: ['route-runs:read'] } }, routeRun.id);
    expect(response.routeRun).toBe(routeRun);
    expect(response.latestTelemetry).toBeNull();
    expect(telemetry.findOne).not.toHaveBeenCalled();
  });

  it('does not use a stale active route to follow a reused vehicle', async () => {
    const routeRun = { id: 'old-route', organizationId: 'org-1', vehicleId: 'vehicle-1',
      status: 'in_progress', workflowStatus: 'in_progress', actualStart: new Date(Date.now() - 120_000) };
    const routes = {
      findOneOrFail: vi.fn(async () => routeRun),
      findOne: vi.fn(async () => ({ id: 'newer-route' })),
    } as any;
    const telemetry = { findOne: vi.fn(async () => ({ id: 'newer-journey-gps' })) } as any;
    const controller = trackingController(routes, telemetry);
    const response = await controller.routeRunTracking(
      { apiKey: { organizationId: 'org-1', scopes: ['route-runs:read'] } }, routeRun.id);
    expect(response.latestTelemetry).toBeNull();
    expect(telemetry.findOne).not.toHaveBeenCalled();
    expect(routes.findOne).toHaveBeenCalledWith(expect.objectContaining({ withDeleted: true }));
  });

  it('retains API-key scope and tenant denial for route tracking', async () => {
    const routeRun = { id: 'route-1', organizationId: 'org-1', vehicleId: 'vehicle-1',
      status: 'in_progress', actualStart: new Date(Date.now() - 60_000) };
    const telemetry = { findOne: vi.fn() } as any;
    const controller = trackingController(createRepo([routeRun]), telemetry);
    await expect(controller.routeRunTracking(
      { apiKey: { organizationId: 'org-1', scopes: [] } }, routeRun.id,
    )).rejects.toThrow('missing required scope');
    await expect(controller.routeRunTracking(
      { apiKey: { organizationId: 'org-2', scopes: ['route-runs:read'] } }, routeRun.id,
    )).rejects.toThrow('not found');
    expect(telemetry.findOne).not.toHaveBeenCalled();
  });
});
