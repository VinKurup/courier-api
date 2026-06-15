import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { ResendClient } from 'src/notifications/resend.client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CONTENT_QUEUE } from 'src/queues/queues.module';
import { ContentEditorialService } from './content-editorial.service';
import { ContentRenderService } from './content-render.service';

export const RENDER_SUBMIT_JOB = 'render-submit';
export const RENDER_WATCHDOG_JOB = 'render-watchdog';
export const CYCLE_TICK_JOB = 'content-cycle-tick';
const WATCHDOG_SCHEDULER_ID = 'content-render-watchdog';
const TICK_SCHEDULER_ID = 'content-cycle-tick-daily';
const STUCK_AFTER_MS = 30 * 60 * 1000;
const ABANDON_AFTER_MS = 2 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface RenderSubmitJobData {
  cycleId: string;
}

@Processor(CONTENT_QUEUE)
export class ContentRenderProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(ContentRenderProcessor.name);

  constructor(
    @InjectQueue(CONTENT_QUEUE) private readonly queue: Queue,
    private readonly prisma: PrismaService,
    private readonly renderService: ContentRenderService,
    private readonly editorial: ContentEditorialService,
    private readonly resend: ResendClient,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    // Every 10 minutes: re-poll stuck renders (webhooks can be missed).
    await this.queue.upsertJobScheduler(
      WATCHDOG_SCHEDULER_ID,
      { pattern: '*/10 * * * *' },
      { name: RENDER_WATCHDOG_JOB, data: {} },
    );
    // Daily 16:00 UTC (≈ 9–10am Mountain): run the editorial cycle tick.
    await this.queue.upsertJobScheduler(
      TICK_SCHEDULER_ID,
      { pattern: '0 16 * * *' },
      { name: CYCLE_TICK_JOB, data: {} },
    );
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case RENDER_SUBMIT_JOB: {
        const { cycleId } = job.data as RenderSubmitJobData;
        try {
          await this.renderService.submitRender(cycleId);
        } catch (err) {
          const attempts = (job.opts.attempts ?? 1) as number;
          if (job.attemptsMade + 1 >= attempts) {
            // Final attempt: park for manual retry from the cockpit.
            await this.prisma.contentCycle.updateMany({
              where: { id: cycleId, status: { in: ['SLOTS_FILLED', 'RENDERING'] } },
              data: { status: 'RENDER_FAILED' },
            });
            this.logger.error(`Cycle ${cycleId}: render submit exhausted retries`);
          }
          throw err;
        }
        return;
      }
      case RENDER_WATCHDOG_JOB:
        await this.sweepStuckRenders();
        return;
      case CYCLE_TICK_JOB:
        await this.runCycleTick();
        return;
      default:
        this.logger.warn(`Unknown content job: ${job.name}`);
    }
  }

  private async runCycleTick(): Promise<void> {
    const enabled = await this.prisma.contentPreferences.findMany({
      where: { enabled: true },
      select: { organizationId: true, cadencePerWeek: true },
    });
    const weekAgo = new Date(Date.now() - WEEK_MS);

    for (const prefs of enabled) {
      const orgId = prefs.organizationId;
      try {
        const open = await this.prisma.contentCycle.findFirst({
          where: { organizationId: orgId, status: { in: ['PROPOSED', 'ASKED', 'SLOTS_FILLED', 'RENDERING', 'RENDER_FAILED'] } },
          select: { id: true },
        });
        if (open) continue;

        const thisWeek = await this.prisma.contentCycle.count({
          where: { organizationId: orgId, createdAt: { gte: weekAgo }, status: { not: 'SKIPPED' } },
        });
        if (thisWeek >= prefs.cadencePerWeek) continue;

        const asksThisWeek = await this.prisma.contentCycle.count({
          where: { organizationId: orgId, createdAt: { gte: weekAgo }, askMessage: { not: null } },
        });

        const result = await this.editorial.propose(orgId, { capExceeded: asksThisWeek >= 1 });
        if (result.ok) await this.notifyProposal(orgId, result.cycleId);
        else this.logger.log(`Tick: no cycle for ${orgId} (${result.reason})`);
      } catch (err) {
        this.logger.warn(`Tick failed for ${orgId}: ${(err as Error).message}`);
      }
    }

    // Stale-ask sweep: skip only after the upload token has expired (7-day window).
    const stale = await this.prisma.contentCycle.findMany({
      where: { status: 'ASKED', uploadTokenExpiresAt: { lt: new Date() } },
      select: { id: true },
    });
    if (stale.length) {
      const ids = stale.map((s: { id: string }) => s.id);
      await this.prisma.contentCycle.updateMany({ where: { id: { in: ids } }, data: { status: 'SKIPPED' } });
      await this.prisma.contentDecision.updateMany({
        where: { cycleId: { in: ids } },
        data: { rejectionReason: 'stale ask — upload token expired with no clips' },
      });
      this.logger.log(`Tick: skipped ${ids.length} stale ASKED cycle(s)`);
    }
  }

  private async notifyProposal(orgId: string, cycleId: string): Promise<void> {
    const to = process.env.CONTENT_ADMIN_EMAIL;
    if (!to) {
      this.logger.warn('CONTENT_ADMIN_EMAIL not set — skipping proposal notification');
      return;
    }
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { organizationId: orgId },
      select: { name: true },
    });
    // Own sender on the verified domain — distinct from the customer-facing
    // orders mailbox. "Studio" ages into the eventual owner-facing version
    // ("your reel is ready") better than a cold "content@".
    await this.resend.send({
      from: `RunYourTable Studio <studio@${process.env.EMAIL_FROM_DOMAIN ?? 'notifications.runyourtable.com'}>`,
      to,
      subject: `Content cycle proposed: ${restaurant?.name ?? orgId}`,
      html: `<p>A new content cycle is awaiting review.</p><p>Restaurant: <b>${restaurant?.name ?? orgId}</b><br>Cycle: <code>${cycleId}</code></p><p>Review it in the cockpit (or via GET /v1/content/admin/cycles/${cycleId}).</p>`,
      text: `New content cycle ${cycleId} proposed for ${restaurant?.name ?? orgId}.`,
    });
  }

  private async sweepStuckRenders(): Promise<void> {
    const now = Date.now();
    const stuck = await this.prisma.contentCycle.findMany({
      where: {
        status: 'RENDERING',
        renderSubmittedAt: { lt: new Date(now - STUCK_AFTER_MS) },
      },
      select: { id: true, renderSubmittedAt: true },
    });
    for (const cycle of stuck) {
      try {
        await this.renderService.checkAndFinalize(cycle.id);
      } catch (err) {
        this.logger.warn(`Watchdog poll failed for cycle ${cycle.id}: ${(err as Error).message}`);
      }
      // Still RENDERING after the poll and submitted >2h ago → give up.
      if (cycle.renderSubmittedAt && now - cycle.renderSubmittedAt.getTime() > ABANDON_AFTER_MS) {
        await this.prisma.contentCycle.updateMany({
          where: { id: cycle.id, status: 'RENDERING' },
          data: { status: 'RENDER_FAILED' },
        });
        this.logger.warn(`Cycle ${cycle.id}: abandoned after 2h in RENDERING`);
      }
    }
  }
}
