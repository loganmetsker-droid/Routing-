import { NotificationsService } from './notifications.service';
import { NotificationDelivery } from './entities/notification-delivery.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

describe('NotificationsService', () => {
  const createRepository = <T extends Record<string, unknown>>(initial: T[] = []) => {
    const items = [...initial];
    return {
      count: jest.fn(async () => 0),
      create: jest.fn((value: T) => ({
        id: `delivery-${items.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...value,
      })),
      find: jest.fn(async () => [...items]),
      findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        items.find((item) =>
          Object.entries(where).every(([key, value]) => item[key] === value),
        ) || null,
      ),
      save: jest.fn(async (value: T) => {
        const index = items.findIndex((item) => item.id === value.id);
        if (index >= 0) items[index] = value;
        else items.push(value);
        return value;
      }),
    } as any;
  };

  const bindTransaction = (deliveries: any, organizations: any, access = createRepository()) => {
    deliveries.manager = { transaction: (work: (manager: unknown) => Promise<unknown>) => work({
      getRepository: (entity: unknown) => entity === Organization ? organizations
        : entity === OrganizationServiceAccess ? access
          : entity === NotificationDelivery ? deliveries : null,
    }) };
  };

  const createConfig = (values: Record<string, string> = {}) => ({
    get: jest.fn((key: string, fallback?: string) => values[key] ?? fallback),
  }) as any;

  it('requires organization scope before querying notification diagnostics', async () => {
    const deliveries = createRepository();
    const service = new NotificationsService(deliveries, createRepository(), createRepository(), createRepository(), createConfig());
    await expect(service.getOverview(undefined as never)).rejects.toThrow('Organization scope is required');
    await expect(service.getOverview(' ')).rejects.toThrow('Organization scope is required');
    expect(deliveries.find).not.toHaveBeenCalled();
    expect(deliveries.count).not.toHaveBeenCalled();
    await service.getOverview('org-a');
    expect(deliveries.find).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'org-a' } }));
  });

  it('reads route deliveries on the supplied transaction connection', async () => {
    const fallback = createRepository();
    const transactionDeliveries = createRepository([{
      id: 'delivery-1', organizationId: 'org-1', routeId: 'route-1',
    }]);
    const service = new NotificationsService(
      fallback, createRepository(), createRepository(), createRepository(), createConfig(),
    );
    const manager = { getRepository: (entity: unknown) => {
      if (entity !== NotificationDelivery) throw new Error('Unexpected transaction repository');
      return transactionDeliveries;
    } };

    await expect(service.list('org-1', 'route-1', manager as any)).resolves.toHaveLength(1);
    expect(transactionDeliveries.find).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', routeId: 'route-1' },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    expect(fallback.find).not.toHaveBeenCalled();
  });

  it('returns bounded pilot-safe notification defaults with SMS disabled', async () => {
    const organizations = createRepository([{
      id: 'org-1',
      settings: {
        notifications: {
          smsEnabled: true,
          onTheWayMinutesBefore: 999,
          completionVarianceThresholdMeters: 1,
        },
      },
    }]);
    const service = new NotificationsService(
      createRepository(),
      createRepository(),
      createRepository(),
      organizations,
      createConfig({ SMS_NOTIFICATIONS_ENABLED: 'false' }),
    );

    await expect(service.getCustomerNotificationPolicy('org-1')).resolves.toMatchObject({
      emailEnabled: true,
      smsEnabled: false,
      scheduledEnabled: true,
      onTheWayEnabled: true,
      onTheWayMinutesBefore: 180,
      onTheWayRequirePreviousCompletion: true,
      completionEnabled: true,
      failureEnabled: true,
      completionVarianceThresholdMeters: 25,
    });
  });

  it('tenant-scopes recipients and reuses existing one-time delivery records', async () => {
    const existingEmail = {
      id: 'delivery-email',
      organizationId: 'org-1',
      routeId: 'route-1',
      jobId: 'job-1',
      eventType: 'en_route',
      channel: 'EMAIL',
    };
    const existingSms = {
      id: 'delivery-sms',
      organizationId: 'org-1',
      routeId: 'route-1',
      jobId: 'job-1',
      eventType: 'en_route',
      channel: 'SMS',
    };
    const deliveries = createRepository([existingEmail, existingSms]);
    const jobs = createRepository([{
      id: 'job-1',
      organizationId: 'org-1',
      customerId: 'customer-1',
      customerEmail: 'customer@example.com',
      customerPhone: '+15555550100',
    }]);
    const customers = createRepository([{
      id: 'customer-1',
      organizationId: 'org-1',
      email: 'customer@example.com',
      phone: '+15555550100',
    }]);
    const organizations = createRepository([{
      id: 'org-1',
      name: 'Acme Fleet',
      settings: { notifications: { emailEnabled: true } },
    }]);
    bindTransaction(deliveries, organizations);
    const service = new NotificationsService(
      deliveries,
      jobs,
      customers,
      organizations,
      createConfig(),
    );

    const result = await service.notifyCustomer({
      organizationId: 'org-1',
      routeId: 'route-1',
      routeRunStopId: 'stop-1',
      jobId: 'job-1',
      eventType: 'en_route',
    });

    expect(jobs.findOne).toHaveBeenCalledWith({
      where: { id: 'job-1', organizationId: 'org-1' },
    });
    expect(customers.findOne).toHaveBeenCalledWith({
      where: { id: 'customer-1', organizationId: 'org-1' },
    });
    expect(result).toEqual([existingEmail, existingSms]);
    expect(deliveries.save).not.toHaveBeenCalled();
  });

  it('records disabled event types as skipped without contacting providers', async () => {
    const deliveries = createRepository();
    const organizations = createRepository([{
      id: 'org-1', name: 'Acme Fleet',
      settings: { notifications: { scheduledEnabled: false } },
    }]);
    bindTransaction(deliveries, organizations);
    const service = new NotificationsService(
      deliveries,
      createRepository([{
        id: 'job-1',
        organizationId: 'org-1',
        customerEmail: 'customer@example.com',
      }]),
      createRepository(),
      organizations,
      createConfig({ POSTMARK_SERVER_TOKEN: 'configured-for-test' }),
    );

    const result = await service.notifyCustomer({
      organizationId: 'org-1',
      routeId: 'route-1',
      jobId: 'job-1',
      eventType: 'assignment',
    });

    expect(result).toHaveLength(2);
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({
        channel: 'EMAIL',
        status: 'SKIPPED',
        failureReason: 'assignment notifications are disabled',
      }),
      expect.objectContaining({
        channel: 'SMS',
        status: 'SKIPPED',
        failureReason: 'assignment notifications are disabled',
      }),
    ]));
    expect(deliveries.save).toHaveBeenCalledTimes(2);
  });

  it('does not contact Postmark for a suspended customer', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ MessageID: 'should-not-send' }) }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const deliveries = createRepository();
      const organizations = createRepository([{ id: 'org-1', name: 'Acme Fleet', settings: {} }]);
      const access = createRepository([{ organizationId: 'org-1', status: 'suspended' }]);
      bindTransaction(deliveries, organizations, access);
      const service = new NotificationsService(deliveries,
        createRepository([{ id: 'job-1', organizationId: 'org-1', customerEmail: 'customer@example.test' }]),
        createRepository(), organizations,
        createConfig({ POSTMARK_SERVER_TOKEN: 'synthetic-only', POSTMARK_FROM_EMAIL: 'sender@example.test' }));
      const result = await service.notifyCustomer({ organizationId: 'org-1', routeId: 'route-1',
        jobId: 'job-1', eventType: 'en_route' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.every((delivery) => delivery.status === 'SKIPPED')).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it('records an uncertain provider result without marking it as a confirmed failure', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('synthetic connection lost after request'); });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const deliveries = createRepository();
      const organizations = createRepository([{ id: 'org-1', name: 'Acme Fleet', settings: {} }]);
      bindTransaction(deliveries, organizations);
      const service = new NotificationsService(deliveries,
        createRepository([{ id: 'job-1', organizationId: 'org-1', customerEmail: 'customer@example.test' }]),
        createRepository(), organizations,
        createConfig({ POSTMARK_SERVER_TOKEN: 'synthetic-only', POSTMARK_FROM_EMAIL: 'sender@example.test' }));
      const result = await service.notifyCustomer({ organizationId: 'org-1', routeId: 'route-1',
        jobId: 'job-1', eventType: 'en_route' });
      expect(result.find((delivery) => delivery.channel === 'EMAIL')).toMatchObject({ status: 'UNKNOWN' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    [503, {}, 'UNKNOWN'],
    [400, { Message: 'Synthetic request rejected' }, 'FAILED'],
    [200, {}, 'UNKNOWN'],
  ])('classifies Postmark HTTP %s with receipt %j as %s', async (status, payload, expected) => {
    const fetchMock = vi.fn(async () => ({ ok: status === 200, status, json: async () => payload }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const deliveries = createRepository();
      const organizations = createRepository([{ id: 'org-1', name: 'Acme Fleet', settings: {} }]);
      bindTransaction(deliveries, organizations);
      const service = new NotificationsService(deliveries,
        createRepository([{ id: 'job-1', organizationId: 'org-1', customerEmail: 'customer@example.test' }]),
        createRepository(), organizations,
        createConfig({ POSTMARK_SERVER_TOKEN: 'synthetic-only', POSTMARK_FROM_EMAIL: 'sender@example.test' }));
      const result = await service.notifyCustomer({ organizationId: 'org-1', routeId: 'route-1',
        jobId: 'job-1', eventType: 'en_route' });
      expect(result[0].status).toBe(expected);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });
});
