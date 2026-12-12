import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** Durable deny records also cover revocations delivered before local session creation. */
@Entity('workos_revocations')
export class WorkosRevocation {
  @PrimaryColumn({ length: 16 })
  kind: 'session' | 'user';

  @PrimaryColumn({ name: 'subject_id', length: 128 })
  subjectId: string;

  @Column({ name: 'event_id', length: 128 })
  eventId: string;

  @Column({ name: 'occurred_at', type: 'timestamptz' })
  occurredAt: Date;

  @CreateDateColumn({ name: 'received_at' })
  receivedAt: Date;
}
