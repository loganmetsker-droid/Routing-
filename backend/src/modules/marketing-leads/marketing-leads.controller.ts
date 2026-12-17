import { Body, Controller, Get, Header, Headers, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { CreateMarketingLeadDto } from './dto/create-marketing-lead.dto';
import { ListMarketingLeadsQueryDto } from './dto/list-marketing-leads-query.dto';
import { UpdateMarketingLeadDto } from './dto/update-marketing-lead.dto';
import { MarketingLeadsService } from './marketing-leads.service';
import { PostmarkBounceDto } from './dto/postmark-bounce.dto';
import { PostmarkEventsService } from './postmark-events.service';
import { PlatformOperatorGuard } from './platform-operator.guard';

@Controller('marketing-leads')
export class MarketingLeadsController {
  constructor(
    private readonly marketingLeads: MarketingLeadsService,
    private readonly postmarkEvents: PostmarkEventsService,
  ) {}

  @Public()
  @Post()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async create(@Body() dto: CreateMarketingLeadDto) {
    await this.marketingLeads.create(dto);
    return { accepted: true };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseGuards(PlatformOperatorGuard)
  async list(@Query() query: ListMarketingLeadsQueryDto) {
    return { leads: await this.marketingLeads.list(query.status) };
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  @UseGuards(PlatformOperatorGuard)
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateMarketingLeadDto,
    @Req() request: { user: { userId: string; sessionId: string; organizationId: string }; requestId?: string },
  ) {
    return { lead: await this.marketingLeads.updateStatus(id, dto.status, {
      actorId: request.user.userId,
      actorSessionId: request.user.sessionId,
      operatorOrganizationId: request.user.organizationId,
      requestId: request.requestId,
    }) };
  }

  @Public()
  @Post('postmark/bounces')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async postmarkBounce(
    @Headers('authorization') authorization: string | undefined,
    @Body() dto: PostmarkBounceDto,
  ) {
    this.postmarkEvents.assertAuthorized(authorization);
    const result = await this.postmarkEvents.recordBounce(dto);
    return {
      accepted: true,
      duplicate: result.duplicate,
      eventId: result.event.id,
      messageId: result.event.messageId,
    };
  }

  @Get('postmark/bounces')
  @Header('Cache-Control', 'no-store')
  @UseGuards(PlatformOperatorGuard)
  async postmarkBounces(@Query('messageId') messageId?: string) {
    return {
      bounces: await this.postmarkEvents.listBounces(messageId?.trim() || undefined),
    };
  }
}
