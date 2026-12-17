import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { ProofStorageService } from '../dispatch/services/proof-storage.service';
import { StaffProofReconciliationService } from './staff-proof-reconciliation.service';

describe('staff proof settlement authorization', () => {
  const operatorOrganizationId = randomUUID();
  const actor = { userId: randomUUID(), organizationId: operatorOrganizationId, sessionId: randomUUID() };
  const dto = { expectedUriSha256: 'a'.repeat(64), expectedPresence: 'present' as const,
    reason: 'Reviewed pending upload and confirmed orphaned object' };

  function service(settings: Record<string, string>) {
    const findOne = vi.fn(async () => ({ id: actor.userId, isActive: true,
      authProvider: 'workos', externalId: 'user_synthetic_proof_operator' }));
    const database = { getRepository: vi.fn(() => ({ findOne })), transaction: vi.fn() } as unknown as DataSource;
    const storage = { checkProofObjectPresence: vi.fn(), deleteProofFile: vi.fn() } as unknown as ProofStorageService;
    const config = { get: (key: string) => settings[key] };
    return { instance: new StaffProofReconciliationService(database, config as never, storage), database, storage, findOne };
  }

  it('denies settlement while the pilot feature is disabled without touching storage or the database', async () => {
    const { instance, database, storage } = service({
      TROVAN_OPERATOR_ORGANIZATION_ID: operatorOrganizationId,
      TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS: 'user_synthetic_proof_operator',
    });
    await expect(instance.settle(randomUUID(), actor, dto)).rejects.toThrow('disabled');
    expect(database.getRepository).not.toHaveBeenCalled();
    expect(storage.deleteProofFile).not.toHaveBeenCalled();
  });

  it('denies a customer-organization actor before any object lookup', async () => {
    const { instance, database, storage } = service({
      TROVAN_PROOF_RECONCILIATION_ENABLED: 'true',
      TROVAN_OPERATOR_ORGANIZATION_ID: operatorOrganizationId,
      TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS: 'user_synthetic_proof_operator',
    });
    await expect(instance.settle(randomUUID(), { ...actor, organizationId: randomUUID() }, dto))
      .rejects.toThrow('operator');
    expect(database.getRepository).not.toHaveBeenCalled();
    expect(storage.deleteProofFile).not.toHaveBeenCalled();
  });

  it('requires a separately approved WorkOS proof-cleanup identity', async () => {
    const { instance, database, storage } = service({
      TROVAN_PROOF_RECONCILIATION_ENABLED: 'true',
      TROVAN_OPERATOR_ORGANIZATION_ID: operatorOrganizationId,
      TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS: 'user_other_operator',
    });
    await expect(instance.settle(randomUUID(), actor, dto)).rejects.toThrow(/approved/i);
    expect(database.transaction).not.toHaveBeenCalled();
    expect(storage.deleteProofFile).not.toHaveBeenCalled();
  });
});
