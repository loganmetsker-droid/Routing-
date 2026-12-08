import type { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import type { CreateMarketingLeadDto } from './dto/create-marketing-lead.dto';
import type { MarketingLead } from './entities/marketing-lead.entity';
import { MarketingLeadsService } from './marketing-leads.service';

const validLead: CreateMarketingLeadDto = {
  name: 'Jordan Lee',
  workEmail: 'jordan@example.com',
  company: 'Example Logistics',
  fleetSize: '16–35',
  exactFleetSize: 24,
  requestType: 'Book demo',
  notes: 'Interested in dispatch and proof workflows.',
  source: 'trytrovan.com',
  pagePath: '/pricing',
};

function createHarness(existing: MarketingLead | null = null) {
  const save = vi.fn(async (lead: MarketingLead) => {
    lead.id ||= 'lead-1';
    lead.createdAt ||= new Date('2026-07-10T20:00:00.000Z');
    lead.updatedAt ||= lead.createdAt;
    return lead;
  });
  const repository = {
    findOne: vi.fn(async () => existing),
    create: vi.fn((input) => ({ ...input }) as MarketingLead),
    save,
    find: vi.fn(async () => []),
  } as unknown as Repository<MarketingLead>;
  const manager = {
    query: vi.fn(async () => []),
    getRepository: vi.fn(() => repository),
    transaction: vi.fn(),
  };
  manager.transaction.mockImplementation(async (operation: (tx: typeof manager) => Promise<unknown>) => operation(manager));
  Object.defineProperty(repository, 'manager', { value: manager });
  const config = {
    get: vi.fn(() => undefined),
  } as unknown as ConfigService;
  return { service: new MarketingLeadsService(repository, config), repository, save, manager };
}

describe('MarketingLeadsService', () => {
  it('persists a validated lead before marking unconfigured notification delivery as skipped', async () => {
    const { service, repository, save, manager } = createHarness();

    const result = await service.create(validLead);

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      workEmail: 'jordan@example.com',
      exactFleetSize: 24,
      status: 'new',
      notificationStatus: 'pending',
    }));
    expect(manager.transaction).toHaveBeenCalledTimes(1);
    expect(manager.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
      [expect.any(Number), expect.any(Number)],
    );
    expect(save).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      id: 'lead-1',
      duplicate: false,
      notificationStatus: 'skipped',
    });
  });

  it('deduplicates only an exact repeat of a new lead during the safety window', async () => {
    const existing = {
      id: 'lead-existing',
      workEmail: validLead.workEmail,
      notificationStatus: 'sent',
    } as MarketingLead;
    const { service, repository, save } = createHarness(existing);

    const result = await service.create(validLead);

    expect(repository.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        workEmail: validLead.workEmail,
        name: validLead.name,
        company: validLead.company,
        fleetSize: validLead.fleetSize,
        exactFleetSize: validLead.exactFleetSize,
        requestType: validLead.requestType,
        notes: validLead.notes,
        source: validLead.source,
        pagePath: validLead.pagePath,
        status: 'new',
      }),
    }));
    expect(repository.create).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(result).toEqual({
      id: 'lead-existing',
      duplicate: true,
      notificationStatus: 'sent',
    });
  });

  it('does not suppress a repeat when the earlier operator notification failed', async () => {
    const { service, repository, save } = createHarness({
      id: 'lead-failed',
      notificationStatus: 'failed',
    } as MarketingLead);

    const result = await service.create(validLead);

    expect(repository.create).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ id: 'lead-1', duplicate: false, notificationStatus: 'skipped' });
  });

  it('quietly accepts honeypot submissions without writing them', async () => {
    const { service, repository, save } = createHarness();

    const result = await service.create({ ...validLead, website: 'https://spam.example' });

    expect(repository.findOne).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(result).toEqual({
      id: 'accepted',
      duplicate: false,
      notificationStatus: 'skipped',
    });
  });
});
