import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { BullModule } from '@nestjs/bull';
import { ThrottlerModule } from '@nestjs/throttler';
import { TerminusModule } from '@nestjs/terminus';
import { APP_GUARD } from '@nestjs/core';
import { join } from 'path';

// Configuration
import { databaseConfig } from './config/database.config';
import { graphqlConfig, isGraphqlEnabled } from './config/graphql.config';

// Guards
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { RequestThrottlerGuard } from './common/guards/request-throttler.guard';

// Feature modules
import { AuthModule } from './modules/auth/auth.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { DepotsModule } from './modules/depots/depots.module';
import { DriversModule } from './modules/drivers/drivers.module';
import { VehiclesModule } from './modules/vehicles/vehicles.module';
import { ShiftsModule } from './modules/shifts/shifts.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { CustomersModule } from './modules/customers/customers.module';
import { DispatchModule } from './modules/dispatch/dispatch.module';
import { RoutesModule } from './modules/routes/routes.module';
import { TrackingModule } from './modules/tracking/tracking.module';
import { PlanningModule } from './modules/planning/planning.module';
import { HealthModule } from './modules/health/health.module';
import { MetricsModule } from './modules/metrics/metrics.module';
import { SubscriptionsModule } from './modules/subscriptions/subscriptions.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PlatformModule } from './modules/platform/platform.module';
import { PublicApiModule } from './modules/public-api/public-api.module';
import { MarketingLeadsModule } from './modules/marketing-leads/marketing-leads.module';
import { StaffOperationsModule } from './modules/staff-operations/staff-operations.module';
import { OnboardingModule } from './modules/onboarding/onboarding.module';
import { AuditModule } from './common/audit/audit.module';
import { RuntimeStatusModule } from './common/runtime/runtime-status.module';
import { WorkosModule } from './common/integrations/workos.module';
import { ErrorMonitoringModule } from './common/monitoring/error-monitoring.module';
import { AccessCodeCryptoModule } from './common/security/access-code-crypto.module';

@Module({
  imports: [
    // Global configuration module
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [
        join(process.cwd(), '.env.local'),
        join(process.cwd(), '.env'),
        join(process.cwd(), '..', '.env.local'),
        join(process.cwd(), '..', '.env'),
      ],
      cache: true,
      expandVariables: true,
    }),

    ThrottlerModule.forRoot([
      {
        ttl: 60_000,
        limit: 120,
      },
    ]),

    // Database - PostgreSQL with TimescaleDB
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: databaseConfig,
    }),

    // GraphQL is disabled by default outside development/test until resolver RBAC
    // matches the REST API authorization surface.
    ...(isGraphqlEnabled()
      ? [
          GraphQLModule.forRootAsync<ApolloDriverConfig>({
            driver: ApolloDriver,
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: graphqlConfig,
          }),
        ]
      : []),

    // BullMQ - Job Queue Management (optional)
    ...(process.env.REDIS_URL || process.env.REDIS_HOST
      ? [
          BullModule.forRootAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: (configService: ConfigService) => {
              const redisUrl = configService.get<string>('REDIS_URL');

              if (redisUrl) {
                const parsed = new URL(redisUrl);
                return {
                  redis: {
                    host: parsed.hostname,
                    port: Number(parsed.port || 6379),
                    password: parsed.password || undefined,
                    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
                  },
                };
              }

              return {
                redis: {
                  host: configService.get('REDIS_HOST', 'localhost'),
                  port: configService.get('REDIS_PORT', 6379),
                  password: configService.get('REDIS_PASSWORD'),
                },
              };
            },
          }),
        ]
      : []),

    // Health checks and monitoring
    TerminusModule,
    WorkosModule,
    ErrorMonitoringModule,
    AccessCodeCryptoModule,
    RuntimeStatusModule,
    HealthModule,
    MetricsModule,
    AuditModule,

    // Feature modules
    AuthModule,
    OrganizationsModule,
    DepotsModule,
    DriversModule,
    VehiclesModule,
    ShiftsModule,
    JobsModule,
    CustomersModule,
    DispatchModule,
    RoutesModule,
    TrackingModule,
    PlanningModule,
    SubscriptionsModule,
    NotificationsModule,
    PlatformModule,
    PublicApiModule,
    MarketingLeadsModule,
    StaffOperationsModule,
    OnboardingModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RequestThrottlerGuard,
    },
  ],
})
export class AppModule {}
