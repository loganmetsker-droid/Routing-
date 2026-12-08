import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppUser } from '../organizations/entities/app-user.entity';
import { PlatformOperatorGuard } from '../marketing-leads/platform-operator.guard';
import { StaffOperationsController } from './staff-operations.controller';
import { StaffOperationsService } from './staff-operations.service';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { PlatformModule } from '../platform/platform.module';
import { StaffSupportSessionsController } from './staff-support-sessions.controller';
import { StaffSupportSessionsService } from './staff-support-sessions.service';
import { StaffRevenueController } from './staff-revenue.controller';
import { StaffRevenueService } from './staff-revenue.service';
import { StaffProofReconciliationController } from './staff-proof-reconciliation.controller';
import { StaffProofReconciliationService } from './staff-proof-reconciliation.service';
import { ProofStorageService } from '../dispatch/services/proof-storage.service';
import { DispatchModule } from '../dispatch/dispatch.module';

@Module({
  imports: [TypeOrmModule.forFeature([AppUser]), SubscriptionsModule, PlatformModule, DispatchModule],
  controllers: [StaffOperationsController, StaffSupportSessionsController, StaffRevenueController,
    StaffProofReconciliationController],
  providers: [StaffOperationsService, StaffSupportSessionsService, StaffRevenueService,
    StaffProofReconciliationService, ProofStorageService, PlatformOperatorGuard],
})
export class StaffOperationsModule {}
