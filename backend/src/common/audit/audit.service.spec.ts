import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditService, normalizeAuditLogLimit } from './audit.service';

function createQueryBuilder() {
  return {
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    getMany: vi.fn().mockResolvedValue([]),
  };
}

function createService(queryBuilder = createQueryBuilder()) {
  const repository = {
    createQueryBuilder: vi.fn().mockReturnValue(queryBuilder),
    create: vi.fn((value) => value),
    save: vi.fn().mockResolvedValue(undefined),
  };
  const configService = {
    get: vi.fn(),
  };
  return {
    service: new AuditService(repository as any, configService as any),
    queryBuilder,
    repository,
  };
}

describe('normalizeAuditLogLimit', () => {
  it('falls back for non-finite limits', () => {
    expect(normalizeAuditLogLimit(Number.NaN)).toBe(100);
    expect(normalizeAuditLogLimit(Number.POSITIVE_INFINITY)).toBe(100);
  });

  it('clamps limits to a bounded positive range', () => {
    expect(normalizeAuditLogLimit(-10)).toBe(1);
    expect(normalizeAuditLogLimit(2.8)).toBe(2);
    expect(normalizeAuditLogLimit(10_000)).toBe(500);
  });
});

describe('AuditService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses a normalized limit for persisted audit queries', async () => {
    const { service, queryBuilder } = createService();

    await service.listPersisted({ limit: 10_000 });

    expect(queryBuilder.limit).toHaveBeenCalledWith(500);
  });

  it('bounds only its recent in-memory cache and still persists every event', () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { service, repository } = createService();
    for (let index = 0; index < 601; index += 1) {
      service.record({ actorId: 'synthetic-actor', actorType: 'user', entityType: 'route',
        entityId: String(index), action: 'route.updated', source: 'user',
        metadata: { organizationId: 'synthetic-org' } });
    }
    expect((service as any).entries).toHaveLength(500);
    expect(service.list(500).map((entry) => entry.entityId)).toEqual(
      Array.from({ length: 500 }, (_, index) => String(600 - index)),
    );
    expect(repository.save).toHaveBeenCalledTimes(601);
    expect(repository.save.mock.calls[0][0]).toMatchObject({ entityId: '0', organizationId: 'synthetic-org' });
    expect(repository.save.mock.calls[600][0]).toMatchObject({ entityId: '600' });
  });

  it('reports persistence failure without logging provider error contents', async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { service, repository } = createService();
    repository.save.mockRejectedValueOnce(new Error('synthetic-private-database-detail'));
    const recorded = service.record({ actorId: 'synthetic-actor', actorType: 'user',
      entityType: 'route', entityId: 'synthetic-route', action: 'route.updated', source: 'user' });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(warn).toHaveBeenCalledWith('Failed to persist audit log');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-private-database-detail');
    expect(service.list()).toEqual([recorded]);
  });
});
