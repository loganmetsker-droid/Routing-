import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HttpModule } from '@nestjs/axios';
import { ScheduleModule } from '@nestjs/schedule';
import { Route } from './entities/route.entity';
import { RerouteRequest } from './entities/reroute-request.entity';
import { DispatchEvent } from './entities/dispatch-event.entity';
import { RouteVersion } from './entities/route-version.entity';
import { RouteRunStop } from './entities/route-run-stop.entity';
import { RouteAssignment } from './entities/route-assignment.entity';
import { StopEvent } from './entities/stop-event.entity';
import { DispatchException } from './entities/dispatch-exception.entity';
import { ProofArtifact } from './entities/proof-artifact.entity';
import { ProofCaptureAction } from './entities/proof-capture-action.entity';
import { ProofUploadIntent } from './entities/proof-upload-intent.entity';
import { RouteRunMessage } from './entities/route-run-message.entity';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Job } from '../jobs/entities/job.entity';
import { JobStop } from '../jobs/entities/job-stop.entity';
import { Telemetry } from '../tracking/entities/telemetry.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { DispatchService } from './dispatch.service';
import { DispatchController } from './dispatch.controller';
import { RouteRunsController } from './route-runs.controller';
import { DispatchWorker } from './dispatch.worker';
import { DispatchGateway } from './dispatch.gateway';
import { DispatchRepository } from './repositories/dispatch.repository';
import { DispatchDomainService } from './services/dispatch-domain.service';
import { DispatchEventsService } from './services/dispatch-events.service';
import { DispatchOptimizerStateService } from './services/dispatch-optimizer-state.service';
import { DispatchPresentationService } from './services/dispatch-presentation.service';
import { OptimizationJobLifecycleService } from './services/optimization-job-lifecycle.service';
import { RouteVersioningService } from './services/route-versioning.service';
import { ProofStorageService } from './services/proof-storage.service';
import { RouteRunsService } from './route-runs.service';
import { PublicTrackingLink } from './entities/public-tracking-link.entity';
import { PublicTrackingLifetimeService } from './services/public-tracking-lifetime.service';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PlatformModule } from '../platform/platform.module';

const scheduleImports = process.env.ENABLE_SCHEDULER === '1' ? [ScheduleModule.forRoot()] : [];

@Module({
  imports: [
    AuthModule,
    NotificationsModule,
    PlatformModule,
    TypeOrmModule.forFeature([
      Route,
      PublicTrackingLink,
      Vehicle,
      Job,
      JobStop,
      Driver,
      Telemetry,
      Organization,
      RerouteRequest,
      DispatchEvent,
      RouteVersion,
      RouteRunStop,
      RouteAssignment,
      StopEvent,
      DispatchException,
      ProofArtifact,
      ProofCaptureAction,
      ProofUploadIntent,
      RouteRunMessage,
      AuthSession,
    ]),
    HttpModule.register({
      timeout: 30000, // 30 second timeout for routing-service calls
      maxRedirects: 5,
    }),
    ...scheduleImports,
  ],
  controllers: [DispatchController, RouteRunsController],
  providers: [
    DispatchService,
    DispatchWorker,
    DispatchGateway,
    DispatchRepository,
    DispatchDomainService,
    DispatchEventsService,
    DispatchOptimizerStateService,
    DispatchPresentationService,
    OptimizationJobLifecycleService,
    ProofStorageService,
    RouteVersioningService,
    RouteRunsService,
    PublicTrackingLifetimeService,
  ],
  exports: [DispatchService, DispatchGateway, ProofStorageService],
})
export class DispatchModule {}
