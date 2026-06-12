import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { CONTENT_QUEUE } from 'src/queues/queues.module';
import { ContentRenderService } from './content-render.service';

export const RENDER_SUBMIT_JOB = 'render-submit';
export const RENDER_WATCHDOG_JOB = 'render-watchdog';
const WATCHDOG_SCHEDULER_ID = 'content-render-watchdog';
const STUCK_AFTER_MS = 30 * 60 * 1000;
const ABANDON_AFTER_MS = 2 * 60 * 60 * 1000;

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
      default:
        this.logger.warn(`Unknown content job: ${job.name}`);
    }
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
