import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { ProofArtifact } from '../modules/dispatch/entities/proof-artifact.entity';
import { ProofUploadIntent } from '../modules/dispatch/entities/proof-upload-intent.entity';
import { proofUploadIntentOwnershipValid, reviewPendingProofUploadIntents } from './review-proof-upload-intents';

describe('pending proof upload operator review', () => {
  const organizationId = randomUUID();
  const routeRunStopId = randomUUID();
  const key = `${organizationId}/${routeRunStopId}/123-12345678-1234-1234-1234-123456789abc-receipt.pdf`;
  const base = {
    id: randomUUID(), organizationId, routeRunStopId,
    storageKey: key, storageUri: `r2://synthetic-bucket/${key}`,
    storageProvider: 'r2', storageBucket: 'synthetic-bucket',
    status: 'pending', createdAt: new Date('2026-10-28T12:00:00Z'),
  } as ProofUploadIntent;

  it('rejects mismatched object ownership, URI, or bucket', () => {
    expect(proofUploadIntentOwnershipValid(base)).toBe(true);
    expect(proofUploadIntentOwnershipValid({ ...base, organizationId: randomUUID() })).toBe(false);
    expect(proofUploadIntentOwnershipValid({ ...base, storageUri: `r2://other/${key}` })).toBe(false);
    expect(proofUploadIntentOwnershipValid({ ...base, storageProvider: 'local', storageBucket: null })).toBe(false);
  });

  it('reports bounded exact-reference evidence without leaking object keys or deleting anything', async () => {
    const find = vi.fn(async () => [base]);
    const findOne = vi.fn(async () => null);
    const database = { getRepository: vi.fn((entity) => entity === ProofUploadIntent ? { find } :
      entity === ProofArtifact ? { findOne } : null) } as unknown as DataSource;
    const reviewed = await reviewPendingProofUploadIntents(database, {
      now: new Date('2026-10-28T13:01:00Z'), limit: 1,
    });
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }));
    expect(findOne).toHaveBeenCalledWith({ where: { uri: base.storageUri } });
    expect(reviewed.rows).toEqual([expect.objectContaining({
      attemptId: base.id, ownershipValid: true, databaseReferenced: false,
      providerObjectPresence: 'not_checked', action: 'operator_reconcile',
    })]);
    expect(JSON.stringify(reviewed)).not.toContain('receipt.pdf');
    expect(JSON.stringify(reviewed)).not.toContain(base.storageUri);
    await expect(reviewPendingProofUploadIntents(database, { limit: 101 })).rejects.toThrow('bounds');
    await expect(reviewPendingProofUploadIntents(database, { minimumAgeMinutes: -1 })).rejects.toThrow('bounds');
  });

  it('probes only valid reserved objects when explicitly requested and preserves unavailable as unknown', async () => {
    const invalid = { ...base, id: randomUUID(), organizationId: randomUUID() };
    const find = vi.fn(async () => [base, invalid]);
    const findOne = vi.fn(async () => null);
    const checkProofObjectPresence = vi.fn(async () => { throw new Error('synthetic-private-provider-key'); });
    const database = { getRepository: vi.fn((entity) => entity === ProofUploadIntent ? { find } :
      entity === ProofArtifact ? { findOne } : null) } as unknown as DataSource;
    const result = await reviewPendingProofUploadIntents(database, {
      now: new Date('2026-10-28T13:01:00Z'), checkStorage: true,
      storage: { checkProofObjectPresence },
    });
    expect(checkProofObjectPresence).toHaveBeenCalledTimes(1);
    expect(checkProofObjectPresence).toHaveBeenCalledWith(expect.objectContaining({ uri: base.storageUri }), {
      organizationId: base.organizationId, routeRunStopId: base.routeRunStopId,
    });
    expect(result.rows.map(row => row.providerObjectPresence)).toEqual(['unavailable', 'skipped_invalid_ownership']);
    expect(JSON.stringify(result)).not.toContain('synthetic-private-provider-key');
    expect(JSON.stringify(result)).not.toContain(base.storageUri);
  });

  it('reports mismatched proof reference ownership instead of treating it as safe absence', async () => {
    const find = vi.fn(async () => [base]);
    const findOne = vi.fn(async () => ({ organizationId: randomUUID(), routeRunStopId: base.routeRunStopId }));
    const database = { getRepository: vi.fn((entity) => entity === ProofUploadIntent ? { find } :
      entity === ProofArtifact ? { findOne } : null) } as unknown as DataSource;
    const result = await reviewPendingProofUploadIntents(database, { now: new Date('2026-10-28T13:01:00Z') });
    expect(result.rows[0]).toMatchObject({ databaseReferenced: true, referenceOwnershipValid: false });
  });
});
