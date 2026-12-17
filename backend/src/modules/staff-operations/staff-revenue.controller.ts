import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { PlatformOperatorGuard } from '../marketing-leads/platform-operator.guard';
import { RecordPilotContractEventDto } from './dto/record-pilot-contract-event.dto';
import { RecordPilotEvaluationEventDto } from './dto/record-pilot-evaluation-event.dto';
import { StaffRevenueService } from './staff-revenue.service';

@Controller('staff/revenue')
@UseGuards(PlatformOperatorGuard)
export class StaffRevenueController {
  constructor(private readonly revenue: StaffRevenueService) {}

  @Get('overview')
  @Header('Cache-Control', 'no-store')
  overview(@Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Query('invoiceEvidence') invoiceEvidence?: string) {
    return invoiceEvidence === 'true'
      ? this.revenue.invoiceStatus(request.user.userId, request.user.sessionId, request.requestId)
      : this.revenue.overview(request.user.userId, request.user.sessionId, request.requestId);
  }

  @Get('organizations/:organizationId/evaluations/latest')
  @Header('Cache-Control', 'no-store')
  organizationEvaluation(
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.revenue.organizationEvaluation(organizationId, request.user.userId,
      request.user.sessionId, request.requestId);
  }

  @Post('organizations/:organizationId/pilot-terms')
  @Header('Cache-Control', 'no-store')
  recordEvent(
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Body() dto: RecordPilotContractEventDto,
  ) {
    return this.revenue.recordEvent(organizationId, request.user.userId, request.user.sessionId,
      dto, request.requestId);
  }

  @Get('organizations/:organizationId/pilot-terms/latest')
  @Header('Cache-Control', 'no-store')
  organizationPilotTerms(
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
  ) {
    return this.revenue.organizationPilotTerms(organizationId, request.user.userId,
      request.user.sessionId, request.requestId);
  }

  @Post('organizations/:organizationId/evaluations')
  @Header('Cache-Control', 'no-store')
  recordEvaluation(
    @Param('organizationId', new ParseUUIDPipe()) organizationId: string,
    @Req() request: { user: { userId: string; sessionId: string }; requestId?: string },
    @Body() dto: RecordPilotEvaluationEventDto,
  ) {
    return this.revenue.recordEvaluationEvent(organizationId, request.user.userId, request.user.sessionId,
      dto, request.requestId);
  }
}
