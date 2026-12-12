import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Patch, Query, Req, UseGuards } from '@nestjs/common';
import { PlatformOperatorGuard } from '../marketing-leads/platform-operator.guard';
import { ChangeServiceAccessDto } from './dto/change-service-access.dto';
import { StaffOperationsService } from './staff-operations.service';

@Controller('staff/organizations')
@UseGuards(PlatformOperatorGuard)
export class StaffOperationsController {
  constructor(private readonly staffOperations: StaffOperationsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  listOrganizations(
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('after') after?: string,
  ) {
    return this.staffOperations.listOrganizations(request.user.userId, request.user.sessionId, after, request.requestId);
  }

  @Get(':organizationId')
  @Header('Cache-Control', 'no-store')
  getOrganizationDetail(
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.staffOperations.getOrganizationDetail(organizationId, request.user.userId,
      request.user.sessionId, request.requestId);
  }

  @Patch(':organizationId/service-access')
  @Header('Cache-Control', 'no-store')
  changeServiceAccess(
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Req() request: { user: { userId: string; sessionId: string } },
    @Body() dto: ChangeServiceAccessDto,
  ) {
    return this.staffOperations.changeServiceAccess(organizationId, request.user.userId,
      request.user.sessionId, dto);
  }
}
