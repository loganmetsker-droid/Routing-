import { Body, Controller, Get, Header, Param, Patch, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { PlatformOperatorGuard } from './platform-operator.guard';
import { WebsiteLeadBridgeService, WebsiteReceiptNotFound } from './website-lead-bridge.service';

@Controller('marketing-leads/website')
@UseGuards(PlatformOperatorGuard)
export class WebsiteLeadBridgeController {
  constructor(private readonly bridge: WebsiteLeadBridgeService) {}

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  async get(@Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    try {
      return await this.bridge.get(id);
    } catch (error) {
      if (error instanceof WebsiteReceiptNotFound) response.setHeader('X-Trovan-Website-Receipt-Miss', error.receiptId);
      throw error;
    }
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  close(@Param('id') id: string, @Body() body: unknown, @Req() request: { user: { userId: string } }) {
    return this.bridge.close(id, body, request.user.userId);
  }
}
