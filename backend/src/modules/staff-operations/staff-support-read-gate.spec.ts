import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { StaffSupportSessionsService } from './staff-support-sessions.service';

const operatorOrganizationId = randomUUID();
const customerOrganizationId = randomUUID();
const staffUserId = randomUUID();
const staffSessionId = randomUUID();
const supportSessionId = randomUUID();

function serviceWithGate(value?: string) {
  const manager = { getRepository: vi.fn(() => { throw new Error('Customer data was queried'); }) };
  const transaction = vi.fn(async (work: (manager: typeof manager) => Promise<unknown>) => work(manager));
  const service = new StaffSupportSessionsService(
    { transaction } as never,
    { get: (key: string) => ({
      TROVAN_OPERATOR_ORGANIZATION_ID: operatorOrganizationId,
      TROVAN_SUPPORT_READS_ENABLED: value,
    })[key] } as never,
    {} as never,
    {} as never,
  );
  return { service, transaction, manager };
}

describe('staff support backend read gate', () => {
  it.each([undefined, 'false', 'TRUE'])('denies session creation with gate %s before touching persistence', async (value) => {
    const { service, transaction } = serviceWithGate(value);
    await expect(service.start(staffUserId, staffSessionId, {
      organizationId: customerOrganizationId,
      reason: 'Customer-reported operational issue',
    })).rejects.toThrow('Support access is disabled');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('denies customer-data reads from an existing session after the gate turns off', async () => {
    const { service, manager } = serviceWithGate('false');
    await expect(service.readOrganizationProfile(supportSessionId, customerOrganizationId,
      staffUserId, staffSessionId, 'A'.repeat(43))).rejects.toThrow('Support access is disabled');
    expect(manager.getRepository).not.toHaveBeenCalled();
  });
});
