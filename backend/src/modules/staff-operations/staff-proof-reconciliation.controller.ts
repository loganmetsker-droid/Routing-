import { Body, Controller, Header, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { PlatformOperatorGuard } from '../marketing-leads/platform-operator.guard';
import { SettleProofUploadIntentDto } from './dto/settle-proof-upload-intent.dto';
import { StaffProofReconciliationService } from './staff-proof-reconciliation.service';

@Controller('staff/proof-upload-intents')
@UseGuards(PlatformOperatorGuard)
export class StaffProofReconciliationController {
  constructor(private readonly reconciliation: StaffProofReconciliationService) {}

  @Post(':intentId/settle')
  @Header('Cache-Control', 'no-store')
  settle(
    @Param('intentId', new ParseUUIDPipe()) intentId: string,
    @Req() request: { user: { userId: string; organizationId: string; sessionId: string }; requestId?: string },
    @Body() dto: SettleProofUploadIntentDto,
  ) {
    return this.reconciliation.settle(intentId, request.user, dto, request.requestId);
  }
}
