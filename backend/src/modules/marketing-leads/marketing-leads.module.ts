import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MarketingLead } from './entities/marketing-lead.entity';
import { PostmarkBounceEvent } from './entities/postmark-bounce-event.entity';
import { MarketingLeadsController } from './marketing-leads.controller';
import { MarketingLeadsService } from './marketing-leads.service';
import { PostmarkEventsService } from './postmark-events.service';
import { AppUser } from '../organizations/entities/app-user.entity';
import { PlatformOperatorGuard } from './platform-operator.guard';
import { WebsiteLeadBridgeController } from './website-lead-bridge.controller';
import { WebsiteLeadBridgeService } from './website-lead-bridge.service';

@Module({
  imports: [TypeOrmModule.forFeature([MarketingLead, PostmarkBounceEvent, AppUser])],
  controllers: [MarketingLeadsController, WebsiteLeadBridgeController],
  providers: [MarketingLeadsService, PostmarkEventsService, PlatformOperatorGuard, WebsiteLeadBridgeService],
  exports: [MarketingLeadsService],
})
export class MarketingLeadsModule {}
