import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** A client action, not a content identity. Legacy proofs have no action. */
@Entity('proof_capture_actions')
export class ProofCaptureAction {
  @PrimaryColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'actor_id', type: 'uuid' })
  actorId: string;

  @Column({ name: 'route_id', type: 'uuid' })
  routeId: string;

  @Column({ name: 'route_run_stop_id', type: 'uuid' })
  routeRunStopId: string;

  @Column({ type: 'varchar', length: 32 })
  kind: string;

  @Column({ type: 'varchar', length: 64 })
  digest: string;

  @Column({ name: 'intent_id', type: 'uuid', nullable: true, unique: true })
  intentId: string | null;

  @Column({ name: 'proof_id', type: 'uuid', nullable: true, unique: true })
  proofId: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
