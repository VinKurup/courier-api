import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { CONTENT_QUEUE } from 'src/queues/queues.module';
import { RENDER_SUBMIT_JOB, CYCLE_TICK_JOB } from './content-render.processor';
import { getTemplate } from './templates/index';
import { Tags } from 'src/auth/tags.decorator';
import { ContentCycleStatus } from 'src/generated/prisma/client';
import { ContentTokenService } from './content-token.service';
import { ContentEditorialService } from './content-editorial.service';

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
    private readonly tokens: ContentTokenService,
    private readonly editorial: ContentEditorialService,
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

  @Get('cycles')
  async listCycles(@Query('status') status?: string) {
    const cycles = await this.prisma.contentCycle.findMany({
      ...(status ? { where: { status: status as ContentCycleStatus } } : {}),
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const orgIds = [...new Set(cycles.map((c) => c.organizationId))];
    const restaurants = await this.prisma.restaurant.findMany({
      where: { organizationId: { in: orgIds } },
      select: { organizationId: true, name: true },
    });
    const nameByOrg = new Map(restaurants.map((r) => [r.organizationId, r.name]));
    return cycles.map((c) => ({ ...c, restaurantName: nameByOrg.get(c.organizationId) ?? c.organizationId }));
  }

  @Get('cycles/:id')
  async getCycle(@Param('id') id: string) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id } });
    if (!cycle) throw new NotFoundException();
    return cycle;
  }

  @Get('cycles/:id/detail')
  async getCycleDetail(@Param('id') id: string) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id } });
    if (!cycle) throw new NotFoundException();
    const clipIds = Object.values(((cycle.slotAssignments ?? {}) as { clipSlots?: Record<string, string> }).clipSlots ?? {});
    const [clips, requests, decision, restaurant] = await Promise.all([
      this.prisma.contentClip.findMany({ where: { id: { in: clipIds } } }),
      this.prisma.cycleClipRequest.findMany({ where: { cycleId: id }, orderBy: { createdAt: 'asc' } }),
      this.prisma.contentDecision.findFirst({ where: { cycleId: id }, orderBy: { createdAt: 'desc' } }),
      this.prisma.restaurant.findFirst({ where: { organizationId: cycle.organizationId }, select: { name: true } }),
    ]);
    return { ...cycle, clips, requests, decision, restaurantName: restaurant?.name ?? cycle.organizationId };
  }

  @Patch('cycles/:id/text')
  async updateCycleText(@Param('id') id: string, @Body() body: { caption?: string; textParams?: Record<string, string> }) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id }, select: { status: true } });
    if (!cycle) throw new NotFoundException();
    if (!['PROPOSED', 'ASKED', 'SLOTS_FILLED', 'DELIVERED', 'RENDER_FAILED'].includes(cycle.status)) {
      throw new BadRequestException(`Cycle is ${cycle.status}; text is no longer editable`);
    }
    await this.prisma.contentCycle.update({
      where: { id },
      data: {
        ...(body.caption !== undefined ? { caption: body.caption } : {}),
        ...(body.textParams !== undefined ? { textParams: body.textParams } : {}),
      },
    });
    return { ok: true };
  }

  /** Re-render after a text edit: DELIVERED/RENDER_FAILED → back through the pipe. */
  @Post('cycles/:id/rerender')
  async rerenderCycle(@Param('id') id: string) {
    const flipped = await this.prisma.contentCycle.updateMany({
      where: { id, status: { in: ['DELIVERED', 'RENDER_FAILED'] } },
      data: { status: 'SLOTS_FILLED' },
    });
    if (flipped.count === 0) throw new BadRequestException('Only delivered or failed cycles can be re-rendered');
    await this.queue.add(RENDER_SUBMIT_JOB, { cycleId: id });
    return { enqueued: true };
  }

  @Post('cycles/:id/mark-posted')
  async markPosted(@Param('id') id: string, @Body() body: { platform: string; url?: string }) {
    if (!body.platform?.trim()) throw new BadRequestException('platform is required');
    const flipped = await this.prisma.contentCycle.updateMany({
      where: { id, status: 'DELIVERED' },
      data: { status: 'POSTED', postedPlatform: body.platform.trim(), postedUrl: body.url?.trim() ?? null },
    });
    if (flipped.count === 0) throw new BadRequestException('Only DELIVERED cycles can be marked posted');
    return { ok: true };
  }

  @Patch('cycles/:id/views')
  async setViews(@Param('id') id: string, @Body() body: { viewsDay7: number }) {
    if (!Number.isFinite(body.viewsDay7) || body.viewsDay7 < 0) throw new BadRequestException('viewsDay7 must be ≥ 0');
    await this.prisma.contentCycle.update({ where: { id }, data: { viewsDay7: Math.round(body.viewsDay7) } });
    return { ok: true };
  }

  @Patch('clips/:id/tags')
  async updateClipTags(@Param('id') id: string, @Body() body: { tags: string[] }) {
    if (!Array.isArray(body.tags)) throw new BadRequestException('tags must be an array');
    await this.prisma.contentClip.update({
      where: { id },
      data: { tags: body.tags.map((t) => String(t).trim()).filter(Boolean) },
    });
    return { ok: true };
  }

  /** Skip this proposal and immediately ask the editorial brain for a fresh take. */
  @Post('cycles/:id/regenerate')
  async regenerateCycle(@Param('id') id: string) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id } });
    if (!cycle) throw new NotFoundException();
    if (cycle.status !== 'PROPOSED') throw new BadRequestException('Only PROPOSED cycles can be regenerated');
    await this.prisma.contentCycle.update({ where: { id }, data: { status: 'SKIPPED' } });
    await this.prisma.contentDecision.updateMany({ where: { cycleId: id }, data: { rejectionReason: 'regenerated' } });
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const asksThisWeek = await this.prisma.contentCycle.count({
      where: { organizationId: cycle.organizationId, createdAt: { gte: weekAgo }, askMessage: { not: null } },
    });
    return this.editorial.propose(cycle.organizationId, { capExceeded: asksThisWeek >= 1 });
  }

  /**
   * The approval gate — the safety layer between agent output and any owner
   * contact or render spend. Library-covered cycles render immediately;
   * cycles needing footage move to ASKED with a 7-day upload token.
   */
  @Post('cycles/:id/approve')
  async approveCycle(@Param('id') id: string) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id } });
    if (!cycle) throw new NotFoundException();
    const unfulfilled = await this.prisma.cycleClipRequest.count({
      where: { cycleId: id, fulfilledByClipId: null },
    });
    if (unfulfilled === 0) {
      const result = await this.prisma.contentCycle.updateMany({
        where: { id, status: 'PROPOSED' },
        data: { status: 'SLOTS_FILLED' },
      });
      if (result.count === 0) {
        throw new BadRequestException('Cycle was already approved or changed state');
      }
      await this.queue.add(RENDER_SUBMIT_JOB, { cycleId: id });
      return { status: 'SLOTS_FILLED' as const };
    }
    const expiresInSeconds = 7 * 24 * 60 * 60;
    const uploadToken = this.tokens.sign('upload', id, { expiresInSeconds });
    const result = await this.prisma.contentCycle.updateMany({
      where: { id, status: 'PROPOSED' },
      data: { status: 'ASKED', uploadTokenExpiresAt: new Date(Date.now() + expiresInSeconds * 1000) },
    });
    if (result.count === 0) {
      throw new BadRequestException('Cycle was already approved or changed state');
    }
    const base = process.env.CONTENT_UPLOAD_BASE_URL ?? 'http://localhost:5174';
    return { status: 'ASKED' as const, uploadToken, uploadUrl: `${base}/upload/${uploadToken}`, askMessage: cycle.askMessage };
  }

  @Post('cycles/:id/skip')
  async skipCycle(@Param('id') id: string, @Body() body: { reason?: string }) {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id } });
    if (!cycle) throw new NotFoundException();
    await this.prisma.contentCycle.update({ where: { id }, data: { status: 'SKIPPED' } });
    if (body.reason?.trim()) {
      await this.prisma.contentDecision.updateMany({
        where: { cycleId: id },
        data: { rejectionReason: body.reason.trim() },
      });
    }
    return { status: 'SKIPPED' as const };
  }

  /** Manual tick trigger so the daily cron never blocks testing or demos. */
  @Post('tick')
  async runTickNow() {
    await this.queue.add(CYCLE_TICK_JOB, {});
    return { enqueued: true };
  }

  @Post('local-events')
  async createLocalEvent(
    @Body() body: { region: string; name: string; kind: string; startsAt: string; endsAt?: string; notes?: string },
  ) {
    if (!body.region?.trim() || !body.name?.trim() || !body.kind?.trim()) {
      throw new BadRequestException('region, name, and kind are required');
    }
    const startsAt = new Date(body.startsAt);
    if (Number.isNaN(startsAt.getTime())) throw new BadRequestException('Invalid startsAt');
    return this.prisma.localEvent.create({
      data: {
        region: body.region.trim().toLowerCase(),
        name: body.name.trim(),
        kind: body.kind.trim(),
        startsAt,
        endsAt: body.endsAt ? new Date(body.endsAt) : null,
        notes: body.notes ?? null,
      },
    });
  }

  @Get('local-events')
  async listLocalEvents(@Query('region') region?: string) {
    return this.prisma.localEvent.findMany({
      where: {
        startsAt: { gte: new Date() },
        ...(region ? { region: { in: [region.trim().toLowerCase(), 'global'] } } : {}),
      },
      orderBy: { startsAt: 'asc' },
      take: 100,
    });
  }

  @Delete('local-events/:id')
  async deleteLocalEvent(@Param('id') id: string) {
    await this.prisma.localEvent.delete({ where: { id } });
    return { deleted: true };
  }
}
