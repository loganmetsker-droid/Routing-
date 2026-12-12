import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type PilotEvaluationEventKind = 'approved' | 'ended';

/** Immutable staff approval history; never a public trial or payment receipt. */
@Entity('pilot_evaluation_events')
@Index(['organizationId', 'effectiveAt'], { unique: true })
export class PilotEvaluationEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ type: 'varchar', length: 16 })
  kind: PilotEvaluationEventKind;

  @Column({ name: 'effective_at', type: 'timestamptz' })
  effectiveAt: Date;

  @Column({ name: 'scheduled_end_at', type: 'timestamptz', nullable: true })
  scheduledEndAt: Date | null;

  @Column({ name: 'approval_reference', type: 'varchar', length: 200 })
  approvalReference: string;

  @Column({ type: 'varchar', length: 500 })
  reason: string;

  @Column({ name: 'approved_by_user_id', type: 'uuid' })
  approvedByUserId: string;

  @CreateDateColumn({ name: 'recorded_at', type: 'timestamptz' })
  recordedAt: Date;
}
