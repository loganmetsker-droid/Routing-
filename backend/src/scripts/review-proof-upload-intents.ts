import { createHash } from 'node:crypto';
import { DataSource, LessThanOrEqual } from 'typeorm';
import { ProofArtifact } from '../modules/dispatch/entities/proof-artifact.entity';
import { ProofUploadIntent, proofUploadIntentOwnershipValid } from '../modules/dispatch/entities/proof-upload-intent.entity';
import { ProofStorageService } from '../modules/dispatch/services/proof-storage.service';

const MAX_RESULTS = 100;
const DEFAULT_MINIMUM_AGE_MINUTES = 60;

export { proofUploadIntentOwnershipValid };

/** Read-only operator inventory. Never infers that an unreferenced object is safe to delete. */
export async function reviewPendingProofUploadIntents(
  database: DataSource,
  options: {
    now?: Date;
    minimumAgeMinutes?: number;
    limit?: number;
    checkStorage?: boolean;
    storage?: Pick<ProofStorageService, 'checkProofObjectPresence'>;
  } = {},
) {
  const minimumAgeMinutes = options.minimumAgeMinutes ?? DEFAULT_MINIMUM_AGE_MINUTES;
  const limit = options.limit ?? 50;
  if (!Number.isInteger(minimumAgeMinutes) || minimumAgeMinutes < 0 ||
    !Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS) {
    throw new Error('Invalid proof-intent review bounds');
  }
  const serverTime = options.now ? null : await database.query('SELECT CURRENT_TIMESTAMP AS now');
  const now = options.now || new Date(serverTime?.[0]?.now);
  if (!Number.isFinite(now.getTime())) throw new Error('Database clock is unavailable for proof-intent review');
  const cutoff = new Date(now.getTime() - minimumAgeMinutes * 60_000);
  const intents = await database.getRepository(ProofUploadIntent).find({
    where: { status: 'pending', createdAt: LessThanOrEqual(cutoff) },
    order: { createdAt: 'ASC' },
    take: limit,
  });
  const proofs = database.getRepository(ProofArtifact);
  const storage = options.checkStorage ? options.storage || new ProofStorageService() : null;
  const rows = [];
  for (const intent of intents) {
    const proof = await proofs.findOne({ where: { uri: intent.storageUri } });
    const ownershipValid = proofUploadIntentOwnershipValid(intent);
    let providerObjectPresence: 'not_checked' | 'skipped_invalid_ownership' | 'present' | 'absent' | 'unavailable' =
      ownershipValid ? 'not_checked' : 'skipped_invalid_ownership';
    if (storage && ownershipValid) {
      try {
        providerObjectPresence = await storage.checkProofObjectPresence({
          uri: intent.storageUri,
          metadata: {
            storageProvider: intent.storageProvider,
            storageBucket: intent.storageBucket || undefined,
            storageKey: intent.storageKey,
          },
        }, { organizationId: intent.organizationId, routeRunStopId: intent.routeRunStopId });
      } catch {
        providerObjectPresence = 'unavailable';
      }
    }
    rows.push({
      attemptId: intent.id,
      organizationId: intent.organizationId,
      routeRunStopId: intent.routeRunStopId,
      createdAt: intent.createdAt.toISOString(),
      provider: intent.storageProvider,
      uriSha256: createHash('sha256').update(intent.storageUri).digest('hex'),
      ownershipValid,
      databaseReferenced: Boolean(proof),
      referenceOwnershipValid: proof ? proof.organizationId === intent.organizationId &&
        proof.routeRunStopId === intent.routeRunStopId : null,
      providerObjectPresence,
      action: 'operator_reconcile',
    });
  }
  return { cutoff: cutoff.toISOString(), count: rows.length, limit, rows };
}

function parseArgs(argv: string[]) {
  const options: { minimumAgeMinutes?: number; limit?: number; checkStorage?: boolean } = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--check-storage') {
      options.checkStorage = true;
      continue;
    }
    const value = Number(argv[++index]);
    if (!Number.isFinite(value) || (flag !== '--limit' && flag !== '--minimum-age-minutes')) {
      throw new Error('Usage: review-proof-upload-intents [--limit 1..100] [--minimum-age-minutes 0..] [--check-storage]');
    }
    if (flag === '--limit') options.limit = value;
    else options.minimumAgeMinutes = value;
  }
  return options;
}

if (require.main === module) {
  (async () => {
    const options = parseArgs(process.argv.slice(2));
    const { AppDataSource } = await import('../data-source');
    await AppDataSource.initialize();
    try {
      const result = await reviewPendingProofUploadIntents(AppDataSource, options);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } finally {
      await AppDataSource.destroy();
    }
  })().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
