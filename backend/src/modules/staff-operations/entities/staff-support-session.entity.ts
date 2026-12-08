import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** A support capability is bound to this record and its original staff login. */
@Entity('staff_support_sessions')
@Index(['staffAuthSessionId', 'expiresAt'])
@Index(['targetOrganizationId', 'createdAt'])
export class StaffSupportSession {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'staff_user_id', type: 'uuid' })
  staffUserId: string;

  @Column({ name: 'staff_auth_session_id', type: 'uuid' })
  staffAuthSessionId: string;

  @Column({ name: 'target_organization_id', type: 'uuid' })
  targetOrganizationId: string;

  @Column({ type: 'varchar', length: 500 })
  reason: string;

  @Column({ name: 'ticket_reference', type: 'varchar', length: 128, nullable: true })
  ticketReference: string | null;

  @Column({ name: 'service_access_version', type: 'integer' })
  serviceAccessVersion: number;

  @Column({ name: 'capability_hash', type: 'varchar', length: 64, unique: true })
  capabilityHash: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  @Column({ name: 'revoked_by_user_id', type: 'uuid', nullable: true })
  revokedByUserId: string | null;
}
