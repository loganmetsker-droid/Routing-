import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export type OrganizationServiceStatus = 'active' | 'suspended';

@Entity('organization_service_access')
export class OrganizationServiceAccess {
  @PrimaryColumn({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status: OrganizationServiceStatus;

  @Column({ type: 'integer', default: 0 })
  version: number;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reason?: string | null;

  @Column({ name: 'changed_by_user_id', type: 'uuid', nullable: true })
  changedByUserId?: string | null;

  @UpdateDateColumn({ name: 'changed_at', type: 'timestamptz' })
  changedAt: Date;
}
