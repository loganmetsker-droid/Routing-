import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import type { CargoLoad } from '../cargo-confirmation';

// Approved snapshots are immutable. A changed recipe gets a new profile ID.
@Entity('fleet_cargo_profiles')
export class FleetCargoProfile {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({name:'organization_id',type:'uuid'}) organizationId: string;
  @Column({type:'varchar',length:100}) name: string;
  @Column({type:'jsonb'}) load: CargoLoad;
  @Column({name:'approved_by',type:'uuid'}) approvedBy: string;
  @CreateDateColumn({name:'approved_at',type:'timestamptz'}) approvedAt: Date;
}
