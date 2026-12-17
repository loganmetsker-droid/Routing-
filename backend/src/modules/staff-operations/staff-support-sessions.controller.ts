import { Body, Controller, Delete, Get, Header, Headers, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { PlatformOperatorGuard } from '../marketing-leads/platform-operator.guard';
import { RenameSupportCustomerDto } from './dto/rename-support-customer.dto';
import { AssignSupportRouteDriverDto } from './dto/assign-support-route-driver.dto';
import { AcknowledgeSupportExceptionDto } from './dto/acknowledge-support-exception.dto';
import { CorrectSupportCustomerContactDto } from './dto/correct-support-customer-contact.dto';
import { RenameSupportJobDto } from './dto/rename-support-job.dto';
import { StartSupportSessionDto } from './dto/start-support-session.dto';
import { StaffSupportSessionsService } from './staff-support-sessions.service';

@Controller('staff/support-sessions')
@UseGuards(PlatformOperatorGuard)
export class StaffSupportSessionsController {
  constructor(private readonly sessions: StaffSupportSessionsService) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  start(
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Body() dto: StartSupportSessionDto,
  ) {
    return this.sessions.start(request.user.userId, request.user.sessionId, dto, request.requestId);
  }

  @Get(':sessionId')
  @Header('Cache-Control', 'no-store')
  get(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Req() request: { user: { userId: string; sessionId: string } },
    @Query('availabilityFor') availabilityFor?: string,
    @Headers('x-trovan-support-capability') capabilityToken?: string,
  ) {
    if (availabilityFor !== undefined) {
      return this.sessions.checkAvailability(sessionId, availabilityFor, request.user.userId,
        request.user.sessionId, capabilityToken ?? '');
    }
    return this.sessions.get(sessionId, request.user.userId, request.user.sessionId);
  }

  @Get(':sessionId/organizations/:organizationId/profile')
  @Header('Cache-Control', 'no-store')
  readOrganizationProfile(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.readOrganizationProfile(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId);
  }

  @Get(':sessionId/organizations/:organizationId/activity')
  @Header('Cache-Control', 'no-store')
  readActivity(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.sessions.readActivity(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId, after);
  }

  @Get(':sessionId/organizations/:organizationId/jobs')
  @Header('Cache-Control', 'no-store')
  readRecentJobs(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.sessions.readRecentJobs(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId, after);
  }

  @Get(':sessionId/organizations/:organizationId/customers')
  @Header('Cache-Control', 'no-store')
  readRecentCustomers(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.sessions.readRecentCustomers(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId, after);
  }

  @Get(':sessionId/organizations/:organizationId/customers/:customerId/contact')
  @Header('Cache-Control', 'no-store')
  readCustomerContact(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.readCustomerContact(sessionId, organizationId, customerId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId);
  }

  @Patch(':sessionId/organizations/:organizationId/customers/:customerId/contact')
  @Header('Cache-Control', 'no-store')
  correctCustomerContact(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Body() dto: CorrectSupportCustomerContactDto,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.correctCustomerContact(sessionId, organizationId, customerId, request.user.userId,
      request.user.sessionId, capabilityToken, dto, request.requestId);
  }

  @Get(':sessionId/organizations/:organizationId/routes')
  @Header('Cache-Control', 'no-store')
  readRecentRoutes(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.sessions.readRecentRoutes(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId, after);
  }

  @Get(':sessionId/organizations/:organizationId/exceptions')
  @Header('Cache-Control', 'no-store')
  readUnresolvedExceptions(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.sessions.readUnresolvedExceptions(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId, after);
  }

  @Patch(':sessionId/organizations/:organizationId/exceptions/:exceptionId/acknowledge')
  @Header('Cache-Control', 'no-store')
  acknowledgeException(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Param('exceptionId', new ParseUUIDPipe()) exceptionId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Body() dto: AcknowledgeSupportExceptionDto,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.acknowledgeException(sessionId, organizationId, exceptionId,
      request.user.userId, request.user.sessionId, capabilityToken, dto, request.requestId);
  }

  @Get(':sessionId/organizations/:organizationId/drivers')
  @Header('Cache-Control', 'no-store')
  readRecentDrivers(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.sessions.readRecentDrivers(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId, after);
  }

  @Get(':sessionId/organizations/:organizationId/vehicles')
  @Header('Cache-Control', 'no-store')
  readRecentVehicles(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.sessions.readRecentVehicles(sessionId, organizationId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId, after);
  }

  @Get(':sessionId/organizations/:organizationId/routes/:routeId')
  @Header('Cache-Control', 'no-store')
  readRouteDetail(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Param('routeId', new ParseUUIDPipe()) routeId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.readRouteDetail(sessionId, organizationId, routeId, request.user.userId,
      request.user.sessionId, capabilityToken, request.requestId);
  }

  @Patch(':sessionId/organizations/:organizationId/routes/:routeId/driver')
  @Header('Cache-Control', 'no-store')
  assignInitialRouteDriver(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Param('routeId', new ParseUUIDPipe()) routeId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Body() dto: AssignSupportRouteDriverDto,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.assignInitialRouteDriver(sessionId, organizationId, routeId,
      request.user.userId, request.user.sessionId, capabilityToken, dto, request.requestId);
  }

  @Patch(':sessionId/organizations/:organizationId/customers/:customerId/name')
  @Header('Cache-Control', 'no-store')
  renameCustomer(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Body() dto: RenameSupportCustomerDto,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.renameCustomer(sessionId, organizationId, customerId, request.user.userId,
      request.user.sessionId, capabilityToken, dto, request.requestId);
  }

  @Patch(':sessionId/organizations/:organizationId/jobs/:jobId/customer-name')
  @Header('Cache-Control', 'no-store')
  renameJobCustomer(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Param('jobId', new ParseUUIDPipe()) jobId: string,
    @Headers('x-trovan-support-capability') capabilityToken: string,
    @Body() dto: RenameSupportJobDto,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.renameJobCustomer(sessionId, organizationId, jobId, request.user.userId,
      request.user.sessionId, capabilityToken, dto, request.requestId);
  }

  @Delete(':sessionId')
  @Header('Cache-Control', 'no-store')
  end(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.sessions.end(sessionId, request.user.userId, request.user.sessionId, request.requestId);
  }
}
