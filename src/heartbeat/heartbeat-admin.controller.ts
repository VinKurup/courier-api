import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Tags } from 'src/auth/tags.decorator';
import { HeartbeatService } from './heartbeat.service';
import { EditHeartbeatDto, SetEnabledDto, SkipHeartbeatDto } from './dto/heartbeat.dto';

/**
 * Platform-admin (power tag) surface for the marketing heartbeat: review the
 * proposed cycles, edit the copy, approve (sends on the newsletter rails),
 * skip, and toggle the per-org enable flag.
 */
@Controller('heartbeat/admin')
@Tags('power')
export class HeartbeatAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly heartbeat: HeartbeatService,
  ) {}

  @Get('cycles')
  async listCycles(@Query('organizationId') organizationId: string) {
    return this.prisma.heartbeatCycle.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  @Get('cycles/:id')
  async getCycle(@Param('id') id: string) {
    return this.prisma.heartbeatCycle.findUnique({ where: { id } });
  }

  @Post('cycles/:id/approve')
  async approve(@Param('id') id: string) {
    return this.heartbeat.approve(id);
  }

  @Post('cycles/:id/skip')
  async skip(@Param('id') id: string, @Body() dto: SkipHeartbeatDto) {
    await this.heartbeat.skip(id, dto.reason);
    return { status: 'SKIPPED' };
  }

  @Post('cycles/:id/text')
  async updateText(@Param('id') id: string, @Body() dto: EditHeartbeatDto) {
    await this.heartbeat.updateText(id, dto.subject, dto.bodyText);
    return { ok: true };
  }

  @Post('preferences')
  async setEnabled(
    @Query('organizationId') organizationId: string,
    @Body() dto: SetEnabledDto,
  ) {
    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { heartbeatEnabled: dto.enabled },
    });
    return { enabled: dto.enabled };
  }
}
