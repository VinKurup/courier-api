import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorageService } from 'src/storage/storage.service';
import { compileEdit } from './compiler/compiler';
import { getTemplate } from './templates/index';
import { ContentTokenService } from './content-token.service';
import { ShotstackClient } from './shotstack.client';
import { resolveBrandForRender, BrandColor, OrgAssets } from './brand-resolver';

const CONTENT_BUCKET = 'content-media';

interface SlotAssignments {
  clipSlots?: Record<string, string>;
}

@Injectable()
export class ContentRenderService {
  private readonly logger = new Logger(ContentRenderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly shotstack: ShotstackClient,
    private readonly tokens: ContentTokenService,
  ) {}

  /** Compile the cycle's filled template, persist the edit spec, submit to Shotstack. */
  async submitRender(cycleId: string): Promise<void> {
    const cycle = await this.prisma.contentCycle.findUnique({
      where: { id: cycleId },
      include: { musicTrack: true },
    });
    if (!cycle) throw new NotFoundException(`Cycle ${cycleId} not found`);
    if (cycle.status !== 'SLOTS_FILLED') {
      throw new BadRequestException(`Cycle ${cycleId} is not in SLOTS_FILLED (got ${cycle.status})`);
    }
    const template = getTemplate(cycle.templateId);
    if (!template) throw new BadRequestException(`Unknown template "${cycle.templateId}"`);

    const assignments = (cycle.slotAssignments ?? {}) as SlotAssignments;
    const clipSlots = assignments.clipSlots ?? {};
    const clipIds = Object.values(clipSlots);
    const clips = await this.prisma.contentClip.findMany({
      where: { id: { in: clipIds }, organizationId: cycle.organizationId },
      select: { id: true, url: true, durationSeconds: true },
    });
    const clipById = new Map(clips.map((c) => [c.id, c]));

    const org = await this.prisma.organization.findUnique({
      where: { id: cycle.organizationId },
      select: { brandProfile: true, assets: true },
    });
    const brandProfile = org?.brandProfile as { colors?: BrandColor[] } | null;
    const assets = org?.assets as OrgAssets | null;
    const brand = resolveBrandForRender(brandProfile?.colors, assets);

    const webhookToken = this.tokens.sign('webhook', cycle.id);
    const publicUrl = process.env.APP_API_PUBLIC_URL ?? '';
    const edit = compileEdit({
      template,
      clips: Object.entries(clipSlots).map(([slotId, clipId]) => {
        const clip = clipById.get(clipId);
        if (!clip) throw new BadRequestException(`Clip ${clipId} for slot "${slotId}" not found in org`);
        return { slotId, src: clip.url, durationSeconds: clip.durationSeconds ?? 0 };
      }),
      textParams: (cycle.textParams ?? {}) as Record<string, string>,
      brand,
      music: cycle.musicTrack ? { src: (cycle.musicTrack as { url: string }).url } : null,
      webhookUrl: publicUrl ? `${publicUrl}/v1/content/webhooks/shotstack?token=${webhookToken}` : null,
    });

    const renderJobId = await this.shotstack.submitRender(edit);
    await this.prisma.contentCycle.update({
      where: { id: cycle.id },
      data: {
        status: 'RENDERING',
        renderJobId,
        editSpec: edit as unknown as object,
        renderSubmittedAt: new Date(),
      },
    });
    await this.prisma.contentClip.updateMany({
      where: { id: { in: clipIds } },
      data: { timesUsed: { increment: 1 } },
    });
    this.logger.log(`Cycle ${cycle.id}: render ${renderJobId} submitted`);
  }

  /**
   * Poll Shotstack for the cycle's render and act on the polled truth.
   * Called by both the webhook (poll-confirm — callbacks are unsigned, so we
   * never trust the callback body) and the watchdog sweep.
   */
  async checkAndFinalize(cycleId: string): Promise<void> {
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id: cycleId } });
    if (!cycle || cycle.status !== 'RENDERING' || !cycle.renderJobId) return;

    const status = await this.shotstack.getRenderStatus(cycle.renderJobId);
    if (status.status === 'failed') {
      await this.prisma.contentCycle.update({
        where: { id: cycle.id },
        data: { status: 'RENDER_FAILED' },
      });
      this.logger.warn(`Cycle ${cycle.id}: render ${cycle.renderJobId} failed`);
      return;
    }
    if (status.status !== 'done' || !status.url) return; // still in flight

    // Re-host: Shotstack URLs expire after 24h; our copy is the durable one.
    const res = await fetch(status.url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`Failed to download rendered video: ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const finalUrl = await this.storage.upload(
      CONTENT_BUCKET,
      `final/${cycle.organizationId}/${cycle.id}.mp4`,
      buffer,
      'video/mp4',
    );
    await this.prisma.contentCycle.update({
      where: { id: cycle.id },
      data: { status: 'DELIVERED', finalVideoUrl: finalUrl },
    });
    this.logger.log(`Cycle ${cycle.id}: delivered (${Math.round(buffer.length / 1024)} KB)`);
  }
}
