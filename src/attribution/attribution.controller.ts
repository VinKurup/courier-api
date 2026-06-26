import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { Public } from 'src/auth/public.decorator';
import { Tags } from 'src/auth/tags.decorator';
import { AttributionService } from './attribution.service';
import { TapDto } from './dto/tap.dto';

@Controller('attribution')
export class AttributionController {
  constructor(private readonly service: AttributionService) {}

  @Post('tap')
  @Public()
  async tap(@Body() dto: TapDto): Promise<{ ok: boolean }> {
    const ok = await this.service.recordTap(dto.token);
    return { ok };
  }

  @Get('campaigns')
  @Tags('power')
  async campaigns(@Query('organizationId') organizationId: string) {
    return this.service.campaignFunnels(organizationId);
  }
}
