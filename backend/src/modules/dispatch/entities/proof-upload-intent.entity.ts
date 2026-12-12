import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type ProofUploadIntentStatus = 'pending' | 'completed' | 'cleaned';

@Entity('proof_upload_intents')
@Index('proof_upload_intents_pending_created_idx', ['status', 'createdAt'])
export class ProofUploadIntent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'route_run_stop_id', type: 'uuid' })
  routeRunStopId: string;

  @Column({ name: 'storage_uri', type: 'text', unique: true })
  storageUri: string;

  @Column({ name: 'storage_key', type: 'text', unique: true })
  storageKey: string;

  @Column({ name: 'storage_provider', type: 'varchar', length: 16 })
  storageProvider: 'local' | 'r2';

  @Column({ name: 'storage_bucket', type: 'varchar', length: 255, nullable: true })
  storageBucket: string | null;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status: ProofUploadIntentStatus;

  @Column({ name: 'proof_id', type: 'uuid', nullable: true })
  proofId: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'settled_at', type: 'timestamptz', nullable: true })
  settledAt: Date | null;
}

/** Validate the exact reserved object against the persisted tenant and stop. */
export function proofUploadIntentOwnershipValid(intent: ProofUploadIntent): boolean {
  const parts = intent.storageKey.split('/');
  if (parts.length !== 3 || parts[0] !== intent.organizationId ||
    parts[1] !== intent.routeRunStopId ||
    !/^\d+-[0-9a-f-]{36}-[a-zA-Z0-9._-]+$/.test(parts[2])) return false;
  if (intent.storageProvider === 'local') {
    return !intent.storageBucket && intent.storageUri === `local-proof://${intent.storageKey}`;
  }
  if (intent.storageProvider === 'r2') {
    return Boolean(intent.storageBucket) &&
      intent.storageUri === `r2://${intent.storageBucket}/${intent.storageKey}`;
  }
  return false;
}
