import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { CONTENT_QUEUE } from 'src/queues/queues.module';
import { RENDER_SUBMIT_JOB } from './content-render.processor';
import { getTemplate } from './templates/index';
import { Tags } from 'src/auth/tags.decorator';

interface DevCycleBody {
  templateId: string;
  clips: Array<{ slotId: string; url: string; durationSeconds: number }>;
  textParams: Record<string, string>;
  caption?: string;
}

/**
 * Platform-admin (power tag) surface. Plan A ships only the dev path needed to
 * drive an end-to-end render; the full cockpit arrives in Plan C.
 */
@Controller('content/admin')
@Tags('power')
export class ContentAdminController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(CONTENT_QUEUE) private readonly queue: Queue,
  ) {}

  @Post('dev-cycles')
  async createDevCycle(@Query('organizationId') organizationId: string, @Body() body: DevCycleBody) {
    if (!getTemplate(body.templateId)) {
      throw new BadRequestException(`Unknown template "${body.templateId}"`);
    }
    const clips = await this.prisma.contentClip.createManyAndReturn({
      data: body.clips.map((c) => ({
        organizationId,
        storagePath: c.url,
        url: c.url,
        mimeType: 'video/mp4',
        durationSeconds: c.durationSeconds,
        tags: ['dev-seed'],
      })),
    });
    const clipSlots: Record<string, string> = {};
    body.clips.forEach((c, i) => {
      clipSlots[c.slotId] = clips[i].id;
    });
    const cycle = await this.prisma.contentCycle.create({
      data: {
        organizationId,
        status: 'SLOTS_FILLED',
        templateId: body.templateId,
        slotAssignments: { clipSlots },
        textParams: body.textParams,
        caption: body.caption ?? null,
      },
      select: { id: true },
    });
    return { id: cycle.id };
  }

  @Post('cycles/:id/render')
  async submitRender(@Param('id') id: string) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id }, select: { id: true, status: true } });
    if (!cycle) throw new NotFoundException();
    if (cycle.status !== 'SLOTS_FILLED' && cycle.status !== 'RENDER_FAILED') {
      throw new BadRequestException(`Cycle is ${cycle.status}; expected SLOTS_FILLED or RENDER_FAILED`);
    }
    if (cycle.status === 'RENDER_FAILED') {
      await this.prisma.contentCycle.update({ where: { id }, data: { status: 'SLOTS_FILLED' } });
    }
    await this.queue.add(RENDER_SUBMIT_JOB, { cycleId: id });
    return { enqueued: true };
  }

  @Get('cycles/:id')
  async getCycle(@Param('id') id: string) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id } });
    if (!cycle) throw new NotFoundException();
    return cycle;
  }
}
