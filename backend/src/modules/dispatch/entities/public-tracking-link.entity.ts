import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type { PublicTrackingResponse } from '../dispatch.types';

@Entity('public_tracking_links')
@Index(['routeId'])
export class PublicTrackingLink {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'route_id', type: 'uuid' }) routeId: string;
  @Column({ name: 'organization_id', type: 'uuid' }) organizationId: string;
  @Column({ name: 'vehicle_id', type: 'uuid', nullable: true }) vehicleId: string | null;
  @Column({ name: 'driver_id', type: 'uuid', nullable: true }) driverId: string | null;
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt: Date;
  @Column({ name: 'location_stopped_at', type: 'timestamptz', nullable: true }) locationStoppedAt: Date | null;
  @Column({ name: 'stop_reason', type: 'text', nullable: true }) stopReason: string | null;
  @Column({ type: 'jsonb' }) summary: PublicTrackingResponse;
}
