import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorageService } from 'src/storage/storage.service';
import { CONTENT_QUEUE } from 'src/queues/queues.module';
import { ContentTokenService } from './content-token.service';
import { RENDER_SUBMIT_JOB } from './content-render.processor';
import { getTemplate } from './templates/index';

const CONTENT_BUCKET = 'content-media';
const MAX_CLIP_BYTES = 500 * 1024 * 1024;
const ALLOWED_CLIP_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
const MIME_TO_EXT: Record<string, string> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };

interface SlotAssignments {
  clipSlots?: Record<string, string>;
}

@Injectable()
export class ContentIntakeService {
  private readonly logger = new Logger(ContentIntakeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly tokens: ContentTokenService,
    @InjectQueue(CONTENT_QUEUE) private readonly queue: Queue,
  ) {}

  /** Verify the upload token and load the cycle, or throw 401. */
  private async resolveCycle(token: string) {
    const cycleId = this.tokens.verify('upload', token ?? '');
    if (!cycleId) throw new UnauthorizedException('This upload link is invalid or has expired');
    const cycle = await this.prisma.contentCycle.findUnique({ where: { id: cycleId } });
    if (!cycle) throw new UnauthorizedException('This upload link is no longer active');
    if (cycle.status !== 'ASKED' && cycle.status !== 'SLOTS_FILLED') {
      throw new BadRequestException(`This request is ${cycle.status === 'SKIPPED' ? 'expired' : 'already submitted'}`);
    }
    return cycle;
  }

  async getState(token: string) {
    const cycle = await this.resolveCycle(token);
    const [requests, restaurant] = await Promise.all([
      this.prisma.cycleClipRequest.findMany({ where: { cycleId: cycle.id }, orderBy: { createdAt: 'asc' } }),
      this.prisma.restaurant.findFirst({ where: { organizationId: cycle.organizationId }, select: { name: true } }),
    ]);
    return {
      status: cycle.status,
      restaurantName: restaurant?.name ?? 'your restaurant',
      askMessage: cycle.askMessage,
      requests: requests.map((r) => ({
        id: r.id,
        slotId: r.slotId,
        description: r.description,
        targetSeconds: r.targetSeconds,
        fulfilled: !!r.fulfilledByClipId,
      })),
    };
  }

  async createUploadIntent(token: string, body: { requestId: string; mimeType: string; sizeBytes: number }) {
    const cycle = await this.resolveCycle(token);
    const request = await this.requireRequest(cycle.id, body.requestId);
    if (!ALLOWED_CLIP_MIMES.has(body.mimeType)) {
      throw new BadRequestException('Video must be MP4, MOV, or WebM');
    }
    if (!Number.isFinite(body.sizeBytes) || body.sizeBytes <= 0 || body.sizeBytes > MAX_CLIP_BYTES) {
      throw new BadRequestException('Video must be under 500 MB');
    }
    const ext = MIME_TO_EXT[body.mimeType];
    const fileName = `clips/${cycle.organizationId}/${cycle.id}/${request.slotId}-${randomUUID()}.${ext}`;
    const { signedUrl, path } = await this.storage.createSignedUploadUrl(CONTENT_BUCKET, fileName);
    return { signedUrl, path };
  }

  async completeUpload(
    token: string,
    body: { requestId: string; path: string; durationSeconds: number; width?: number; height?: number; mimeType: string },
  ) {
    const cycle = await this.resolveCycle(token);
    const request = await this.requireRequest(cycle.id, body.requestId);

    if (request.fulfilledByClipId) {
      throw new BadRequestException('This shot already has a clip — refresh the page');
    }

    const expectedPrefix = `clips/${cycle.organizationId}/${cycle.id}/`;
    if (!body.path.startsWith(expectedPrefix)) {
      throw new BadRequestException('Invalid upload path');
    }

    const template = getTemplate(cycle.templateId);
    const slot = template?.clipSlots.find((s) => s.id === request.slotId);
    if (slot && (!Number.isFinite(body.durationSeconds) || body.durationSeconds < slot.minSeconds)) {
      throw new BadRequestException(
        `That clip is too short — this shot needs at least ${slot.minSeconds} seconds. Got another take?`,
      );
    }

    const url = this.storage.publicUrl(CONTENT_BUCKET, body.path);
    const clip = await this.prisma.contentClip.create({
      data: {
        organizationId: cycle.organizationId,
        storagePath: body.path,
        url,
        mimeType: body.mimeType,
        durationSeconds: body.durationSeconds,
        width: body.width ?? null,
        height: body.height ?? null,
        tags: [request.description, 'owner-upload'],
        requestedByCycleId: cycle.id,
      },
      select: { id: true },
    });
    await this.prisma.cycleClipRequest.update({ where: { id: request.id }, data: { fulfilledByClipId: clip.id } });

    const assignments = (cycle.slotAssignments ?? {}) as SlotAssignments;
    const clipSlots = { ...(assignments.clipSlots ?? {}), [request.slotId]: clip.id };
    await this.prisma.contentCycle.update({
      where: { id: cycle.id },
      data: { slotAssignments: { clipSlots } },
    });
    this.logger.log(`Cycle ${cycle.id}: slot ${request.slotId} fulfilled by ${clip.id}`);
    return { clipId: clip.id, slotId: request.slotId };
  }

  /** "That's everything" — flip to SLOTS_FILLED + render if all required slots are covered. */
  async finish(token: string): Promise<{ complete: true } | { complete: false; missing: string[] }> {
    const cycle = await this.resolveCycle(token);
    if (cycle.status === 'SLOTS_FILLED') return { complete: true };
    const template = getTemplate(cycle.templateId);
    if (!template) throw new BadRequestException('Unknown template');
    const clipSlots = ((cycle.slotAssignments ?? {}) as SlotAssignments).clipSlots ?? {};
    const requests = await this.prisma.cycleClipRequest.findMany({ where: { cycleId: cycle.id } });
    const fulfilledSlotIds = new Set(requests.filter((r) => r.fulfilledByClipId).map((r) => r.slotId));

    const missing = template.clipSlots
      .filter((s) => s.required && !clipSlots[s.id] && !fulfilledSlotIds.has(s.id))
      .map((s) => s.id);
    if (missing.length) return { complete: false, missing };

    const flipped = await this.prisma.contentCycle.updateMany({
      where: { id: cycle.id, status: 'ASKED' },
      data: { status: 'SLOTS_FILLED' },
    });
    if (flipped.count === 1) {
      await this.queue.add(RENDER_SUBMIT_JOB, { cycleId: cycle.id });
      this.logger.log(`Cycle ${cycle.id}: intake complete, render enqueued`);
    }
    return { complete: true };
  }

  private async requireRequest(cycleId: string, requestId: string) {
    const request = await this.prisma.cycleClipRequest.findUnique({ where: { id: requestId } });
    if (!request || request.cycleId !== cycleId) throw new BadRequestException('Unknown shot request');
    return request;
  }
}
