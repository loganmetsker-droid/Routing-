import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type PilotContractEventKind = 'contract' | 'terminated';

/** Immutable, manually approved commercial terms. Never a payment receipt. */
@Entity('pilot_contract_events')
@Index(['organizationId', 'effectiveAt'], { unique: true })
export class PilotContractEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ type: 'varchar', length: 16 })
  kind: PilotContractEventKind;

  @Column({ name: 'effective_at', type: 'timestamptz' })
  effectiveAt: Date;

  @Column({ name: 'document_reference', type: 'varchar', length: 200 })
  documentReference: string;

  @Column({ name: 'document_sha256', type: 'char', length: 64 })
  documentSha256: string;

  @Column({ name: 'monthly_base_cents', type: 'integer', default: 0 })
  monthlyBaseCents: number;

  @Column({ name: 'recurring_discount_cents', type: 'integer', default: 0 })
  recurringDiscountCents: number;

  @Column({ name: 'approved_by_user_id', type: 'uuid' })
  approvedByUserId: string;

  @CreateDateColumn({ name: 'recorded_at', type: 'timestamptz' })
  recordedAt: Date;
}
