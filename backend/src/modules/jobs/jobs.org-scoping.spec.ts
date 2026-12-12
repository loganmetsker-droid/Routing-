import { BadRequestException, NotFoundException } from '@nestjs/common';
import { JobPriority, JobStatus, type Job } from './entities/job.entity';
import { JobsService } from './jobs.service';
import { confirmedTestJob } from '../../../test/fixtures/confirmed-cargo';
import { MAX_JOBS_PER_IMPORT } from './dto/import-jobs.dto';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { Route } from '../dispatch/entities/route.entity';

type Where = Record<string, unknown>;

describe('JobsService organization scoping', () => {
  function matchesWhere(item: Record<string, any>, where: Where) {
    return Object.entries(where).every(([key, value]) => item[key] === value);
  }

  function createQueryBuilder(items: Record<string, any>[] = []) {
    const state = {
      whereClauses: [] as Array<{ clause: string; params?: Record<string, unknown> }>,
      orderClauses: [] as Array<{ column: string; direction: string }>,
    };

    const builder: any = {
      state,
      andWhere: jest.fn((clause: string, params?: Record<string, unknown>) => {
        state.whereClauses.push({ clause, params });
        return builder;
      }),
      where: jest.fn((clause: string, params?: Record<string, unknown>) => {
        state.whereClauses.push({ clause, params });
        return builder;
      }),
      orderBy: jest.fn((column: string, direction: string) => {
        state.orderClauses.push({ column, direction });
        return builder;
      }),
      addOrderBy: jest.fn((column: string, direction: string) => {
        state.orderClauses.push({ column, direction });
        return builder;
      }),
      getMany: jest.fn(async () => items),
      select: jest.fn(() => builder),
      addSelect: jest.fn(() => builder),
      groupBy: jest.fn(() => builder),
      getRawMany: jest.fn(async () => []),
      update: jest.fn(() => builder),
      set: jest.fn((value: Record<string, unknown>) => {
        (state as any).updateValues = value;
        return builder;
      }),
      execute: jest.fn(async () => {
        const params = Object.assign({}, ...state.whereClauses.map((item) => item.params || {}));
        const index = items.findIndex((item) => item.id === params.id &&
          item.organizationId === params.organizationId && item.revision === params.expectedRevision &&
          !item.assignedRouteId && [JobStatus.PENDING, JobStatus.UNSCHEDULED].includes(item.status));
        if (index < 0) return { affected: 0 };
        items[index] = { ...items[index], ...(state as any).updateValues, revision: items[index].revision + 1 };
        return { affected: 1 };
      }),
    };

    return builder;
  }

  function createJobRepo(initial: Record<string, any>[] = [], serviceStatus: 'active' | 'suspended' = 'active') {
    const items = [...initial];
    const queryBuilder = createQueryBuilder(items);

    const repository: any = {
      items,
      queryBuilder,
      create: jest.fn((value: Partial<Job>) => ({ id: value.id || 'job-new', ...value })),
      save: jest.fn(async (value: Record<string, any>) => {
        const index = items.findIndex((candidate) => candidate.id === value.id);
        if (index >= 0) items[index] = { ...items[index], ...value };
        else items.push(value);
        return value;
      }),
      findOne: jest.fn(async ({ where }: { where: Where }) => items.find((item) => matchesWhere(item, where)) || null),
      createQueryBuilder: jest.fn(() => queryBuilder),
      softRemove: jest.fn(async (value: Record<string, any>) => value),
      count: jest.fn(async () => items.length),
      find: jest.fn(async () => items),
    };
    repository.manager = {
      getRepository: jest.fn((entity) => entity === Organization
        ? { findOne: jest.fn(async ({ where }: { where: Where }) => ({ id: where.id })) }
        : entity === OrganizationServiceAccess
          ? { findOne: jest.fn(async () => serviceStatus === 'suspended'
              ? { status: 'suspended' } : null) }
          : repository),
      transaction: jest.fn(async (work: (manager: any) => Promise<unknown>) =>
        work(repository.manager)),
    };
    return repository;
  }

  function createCustomerRepo(initial: Record<string, any>[] = []) {
    const items = [...initial];
    return {
      findOne: jest.fn(async ({ where }: { where: Where }) => items.find((item) => matchesWhere(item, where)) || null),
    } as any;
  }

  const actor = { userId: 'user-1', organizationId: 'org-1' };

  it('masks job webhook payloads without removing stored access credentials', async () => {
    const jobs = createJobRepo([{ id: 'job-1', organizationId: 'org-1', status: JobStatus.PENDING,
      customerName: 'Own job', deliveryAddress: 'One St', routingRequirements: {
        site: { accessCode: 'synthetic-door-code', accessCodeEncrypted: { ciphertext: 'synthetic-envelope' } },
      } }]);
    const events = { dispatchWebhookEvent: jest.fn() };
    const service = new JobsService(jobs, createCustomerRepo(), undefined, events as any);
    await service.update('job-1', { notes: 'Updated' }, actor);
    const event = events.dispatchWebhookEvent.mock.calls[0][0];
    expect(event.payload.job.routingRequirements.site).toEqual({ accessCodeConfigured: true });
    expect(jobs.items[0].routingRequirements.site.accessCode).toBe('synthetic-door-code');
    expect(jobs.items[0].routingRequirements.site.accessCodeEncrypted.ciphertext).toBe('synthetic-envelope');
    await service.create({ customerName: 'New job', deliveryAddress: 'Two St',
      routingRequirements: { site: { accessCode: 'synthetic-new-code' } } } as any, actor);
    expect(events.dispatchWebhookEvent.mock.calls[1][0].payload.job.routingRequirements.site.accessCode).toBeUndefined();
  });

  for (const field of ['customerId', 'assignedRouteId'] as const) {
    for (const target of ['foreign', 'missing', 'own']) {
      it(`checks ${field} ownership before any update side effects (${target})`, async () => {
        const original = { ...confirmedTestJob('job-1','org-1'), customerName: 'Own job',
          deliveryAddress: 'One St', status: JobStatus.PENDING, priority: JobPriority.NORMAL, revision: 1 };
        const jobs = createJobRepo([original]);
        const references = createCustomerRepo([
          { id: 'foreign', organizationId: 'org-2' },
          { id: 'own', organizationId: 'org-1' },
        ]);
        const getRepository = jobs.manager.getRepository;
        jobs.manager.getRepository = jest.fn((entity) => entity === Route
          ? references : getRepository(entity));
        const events = { dispatchWebhookEvent: jest.fn() };
        const service = new JobsService(jobs, references, undefined, events as any);
        const remove = jest.spyOn(service, 'removeFromQueue').mockResolvedValue(undefined);
        const attempt = service.update('job-1', {
          [field]: target, status: JobStatus.ASSIGNED, expectedRevision: 1,
        }, actor);
        if (target === 'own' && field === 'customerId') {
          await expect(attempt).resolves.toMatchObject({ [field]: 'own', organizationId: 'org-1' });
          expect(jobs.queryBuilder.execute).toHaveBeenCalledTimes(1);
          expect(events.dispatchWebhookEvent).toHaveBeenCalledTimes(1);
        } else {
          if (target === 'own') {
            await expect(attempt).rejects.toThrow('planning or dispatch');
          } else {
            await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
          }
          expect(jobs.save).not.toHaveBeenCalled();
          expect(remove).not.toHaveBeenCalled();
          expect(events.dispatchWebhookEvent).not.toHaveBeenCalled();
          expect(jobs.items[0]).toMatchObject(original);
        }
        expect(references.findOne).toHaveBeenCalledWith({ where: { id: target, organizationId: 'org-1' } });
      });
    }
  }

  it.each([
    ['completed status', { status: JobStatus.COMPLETED }],
    ['completion timestamp', { completedAt: '2026-09-21T16:00:00.000Z' }],
  ])('does not let a generic job edit set %s on routed work', async (_label, patch) => {
    const original = { id: 'job-1', organizationId: 'org-1', status: JobStatus.IN_PROGRESS,
      assignedRouteId: 'route-1', completedAt: null, notes: null };
    const jobs = createJobRepo([original]);
    const events = { dispatchWebhookEvent: jest.fn() };
    const service = new JobsService(jobs, createCustomerRepo(), undefined, events as any);

    await expect(service.update('job-1', { ...patch, notes: 'MUST NOT PERSIST' }, actor))
      .rejects.toThrow('stop/proof workflow');
    expect(jobs.items[0]).toMatchObject(original);
    expect(jobs.save).not.toHaveBeenCalled();
    expect(events.dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it('does not let the lifecycle mutation complete routed work', async () => {
    const original = { id: 'job-1', organizationId: 'org-1', status: JobStatus.IN_PROGRESS,
      assignedRouteId: 'route-1', completedAt: null };
    const jobs = createJobRepo([original]);
    const service = new JobsService(jobs, createCustomerRepo());

    await expect(service.updateLifecycle('job-1', { status: JobStatus.COMPLETED }, actor))
      .rejects.toThrow('stop/proof workflow');
    expect(jobs.items[0]).toMatchObject(original);
    expect(jobs.save).not.toHaveBeenCalled();
  });

  it('does not let a generic job edit attach work to a route', async () => {
    const original = { id: 'job-1', organizationId: 'org-1', status: JobStatus.PENDING,
      assignedRouteId: null };
    const jobs = createJobRepo([original]);
    const routes = createCustomerRepo([{ id: 'route-1', organizationId: 'org-1' }]);
    const getRepository = jobs.manager.getRepository;
    jobs.manager.getRepository = jest.fn((entity) => entity === Route
      ? routes : getRepository(entity));
    const events = { dispatchWebhookEvent: jest.fn() };
    const service = new JobsService(jobs, createCustomerRepo(), undefined, events as any);

    await expect(service.update('job-1', { assignedRouteId: 'route-1' }, actor))
      .rejects.toThrow('planning or dispatch');
    expect(jobs.items[0]).toMatchObject(original);
    expect(jobs.save).not.toHaveBeenCalled();
    expect(events.dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it('scopes create and findOne to the actor organization', async () => {
    const jobs = createJobRepo([
      { id: 'job-1', organizationId: 'org-1', customerName: 'Org 1', deliveryAddress: 'One St', status: JobStatus.PENDING, priority: JobPriority.NORMAL },
      { id: 'job-2', organizationId: 'org-2', customerName: 'Org 2', deliveryAddress: 'Two St', status: JobStatus.PENDING, priority: JobPriority.NORMAL },
    ]);
    const customers = createCustomerRepo([
      { id: 'customer-1', organizationId: 'org-1', name: 'ACME', phone: '555', email: 'ops@acme.test', defaultAddress: 'Dock 1' },
    ]);

    const service = new JobsService(jobs, customers);

    const created = await service.create(
      {
        customerId: 'customer-1',
        customerName: 'ACME',
        deliveryAddress: 'Dock 1',
        timeWindowStart: '2026-04-16T09:00:00.000Z',
        timeWindowEnd: '2026-04-16T10:00:00.000Z',
      } as any,
      actor,
    );

    expect(created.organizationId).toBe('org-1');
    expect(created.routingRequirements?.load).toMatchObject({
      palletCount: 1,
      palletLengthIn: 48,
      palletWidthIn: 40,
      palletWeightLb: 600,
      stackable: true,
    });
    await expect(service.findOne('job-2', actor)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.findOne('job-1', actor)).resolves.toMatchObject({ id: 'job-1', organizationId: 'org-1' });
  });

  it('rejects create and import before persistence or outbound effects when service is suspended', async () => {
    const jobs = createJobRepo([], 'suspended');
    const queue = { add: jest.fn() };
    const events = { dispatchWebhookEvent: jest.fn() };
    const service = new JobsService(jobs, createCustomerRepo(), queue as any, events as any);
    const draft = { customerName: 'Suspended customer', deliveryAddress: 'Two St' } as any;

    await expect(service.create(draft, actor)).rejects.toThrow('Customer service is unavailable');
    await expect(service.importJobs([draft], actor)).rejects.toThrow('Customer service is unavailable');
    expect(jobs.save).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(events.dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it('rejects an oversized import before creating, geocoding, queuing, or dispatching anything', async () => {
    const jobs = createJobRepo();
    const queue = { add: jest.fn() };
    const events = { dispatchWebhookEvent: jest.fn() };
    const service = new JobsService(jobs, createCustomerRepo(), queue as any, events as any);
    const create = jest.spyOn(service, 'create');
    const draft = { customerName: 'Batch job', deliveryAddress: '100 Main St' } as any;

    await expect(service.importJobs(Array.from({ length: MAX_JOBS_PER_IMPORT + 1 }, () => draft), actor))
      .rejects.toThrow(`at most ${MAX_JOBS_PER_IMPORT}`);
    expect(create).not.toHaveBeenCalled();
    expect(jobs.save).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(events.dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it('keeps only a bounded number of geocoding results in a long-running service', () => {
    const service = new JobsService(createJobRepo(), createCustomerRepo());
    const cache = (service as any).geocodeCache as Map<string, unknown>;
    for (let index = 0; index < 257; index += 1) {
      (service as any).cacheGeocode(`address-${index}`, { lat: 39, lng: -105 });
    }
    expect(cache.size).toBe(256);
    expect(cache.has('address-0')).toBe(false);
    expect(cache.has('address-256')).toBe(true);
    (service as any).cacheGeocode('x'.repeat(513), null);
    expect(cache.size).toBe(256);
  });

  it('normalizes incoming GeoJSON job coordinates for route planning', async () => {
    const jobs = createJobRepo();
    const customers = createCustomerRepo();
    const service = new JobsService(jobs, customers);

    const created = await service.create(
      {
        customerName: 'Geo Customer',
        deliveryAddress: '1801 California St, Denver, CO 80202',
        pickupAddress: '4100 Jackson St, Denver, CO 80216',
        pickupLocation: { type: 'Point', coordinates: [-104.9432, 39.7745] },
        deliveryLocation: { type: 'Point', coordinates: [-104.9892, 39.7478] },
        timeWindowStart: '2026-04-16T09:00:00.000Z',
        timeWindowEnd: '2026-04-16T10:00:00.000Z',
      } as any,
      actor,
    );

    expect(created.pickupLocation).toEqual({ lat: 39.7745, lng: -104.9432 });
    expect(created.deliveryLocation).toEqual({ lat: 39.7478, lng: -104.9892 });
  });

  describe('stored provider coordinates', () => {
    const draft = { customerName: 'Fixture customer', deliveryAddress: '42 Fixture Street, Denver, CO' };
    const point = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-104.98, 39.74] } }],
    };

    function setup(approved: string, reserve: () => Promise<number>, redisStatus = 'ready') {
      const jobs = createJobRepo();
      const evalCommand = jest.fn(reserve);
      const queue = {
        client: { status: redisStatus, eval: evalCommand },
        toKey: (name: string) => `fixture:jobs:${name}`,
        add: jest.fn(async () => undefined),
      };
      const settings: Record<string, string> = {
        NODE_ENV: 'staging',
        GEOCODING_PROVIDER: 'mapbox',
        GEOCODING_API_KEY: 'fixture-key',
        GEOCODING_PERMANENT_ENABLED: approved,
        GEOCODING_MONTHLY_REQUEST_LIMIT: '100',
        GEOCODING_COUNTRY: 'us',
      };
      const service = new JobsService(jobs, createCustomerRepo(), queue as any, undefined,
        { get: (key: string, fallback?: unknown) => settings[key] ?? fallback } as any);
      return { jobs, service, evalCommand };
    }

    it('reserves a request before looking up and saving valid permanent coordinates', async () => {
      const { service, jobs, evalCommand } = setup('true', async () => 1);
      const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, request) => {
        expect(evalCommand).toHaveBeenCalledTimes(1);
        expect(new URL(String(url)).searchParams.get('permanent')).toBe('true');
        expect(request?.redirect).toBe('error');
        return Response.json(point);
      });
      try {
        const job = await service.create(draft, actor);
        expect(job.deliveryLocation).toEqual({ lat: 39.74, lng: -104.98 });
        expect(jobs.save).toHaveBeenCalledWith(expect.objectContaining({
          organizationId: actor.organizationId,
          deliveryLocation: { lat: 39.74, lng: -104.98 },
        }));
        await service.create(draft, actor);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(evalCommand).toHaveBeenCalledTimes(1);
      } finally {
        fetchMock.mockRestore();
      }
    });

    it.each([
      ['disabled', 'false', 'ready', async () => 1, false],
      ['exhausted', 'true', 'ready', async () => 0, true],
      ['offline counter', 'true', 'reconnecting', async () => 1, false],
      ['failed reservation', 'true', 'ready', async () => { throw new Error('counter offline'); }, true],
    ] as const)('does not call Mapbox when %s and preserves user-provided coordinates', async (
      _reason, approved, status, reserve, attempted,
    ) => {
      const { service, evalCommand } = setup(approved, reserve, status);
      const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected outbound call'));
      try {
        const job = await service.create(draft, actor);
        expect(job.deliveryLocation).toBeUndefined();
        expect(evalCommand).toHaveBeenCalledTimes(attempted ? 1 : 0);
        const supplied = await service.create({ ...draft, deliveryLocation: { lat: 39.7, lng: -104.9 } }, actor);
        expect(supplied.deliveryLocation).toEqual({ lat: 39.7, lng: -104.9 });
        expect(evalCommand).toHaveBeenCalledTimes(attempted ? 1 : 0);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }
    });

    it('does not retry or invent a coordinate when Mapbox denies a reserved request', async () => {
      const { service, evalCommand } = setup('true', async () => 1);
      const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 403 }));
      try {
        expect((await service.create(draft, actor)).deliveryLocation).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(evalCommand).toHaveBeenCalledTimes(1);
      } finally {
        fetchMock.mockRestore();
      }
    });
  });

  it('rejects linking a job to a customer from another organization', async () => {
    const jobs = createJobRepo();
    const customers = createCustomerRepo([
      { id: 'customer-2', organizationId: 'org-2', name: 'Other Org', defaultAddress: 'Elsewhere' },
    ]);

    const service = new JobsService(jobs, customers);

    await expect(
      service.create(
        {
          customerId: 'customer-2',
          customerName: 'Other Org',
          deliveryAddress: 'Elsewhere',
          timeWindowStart: '2026-04-16T09:00:00.000Z',
          timeWindowEnd: '2026-04-16T10:00:00.000Z',
        } as any,
        actor,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('adds organization filters to list queries', async () => {
    const jobs = createJobRepo([{ id: 'job-1', organizationId: 'org-1' }]);
    const customers = createCustomerRepo();
    const service = new JobsService(jobs, customers);

    await service.findAll(undefined, undefined, undefined, undefined, undefined, actor);

    expect(jobs.createQueryBuilder).toHaveBeenCalledWith('job');
    expect(jobs.queryBuilder.state.whereClauses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          clause: expect.stringContaining('job.organization_id = :organizationId'),
          params: expect.objectContaining({ organizationId: 'org-1' }),
        }),
      ]),
    );
  });
});
