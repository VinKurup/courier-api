import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { HEARTBEAT_QUEUE } from 'src/queues/queues.module';
import { HeartbeatService } from './heartbeat.service';

export const HEARTBEAT_TICK_JOB = 'heartbeat-tick';
const HEARTBEAT_SCHEDULER_ID = 'heartbeat-daily';

@Processor(HEARTBEAT_QUEUE)
export class HeartbeatProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(HeartbeatProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly heartbeat: HeartbeatService,
    @InjectQueue(HEARTBEAT_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    // Daily 17:00 UTC — offset from the content tick (16:00) so they don't pile up.
    await this.queue.upsertJobScheduler(
      HEARTBEAT_SCHEDULER_ID,
      { pattern: '0 17 * * *' },
      { name: HEARTBEAT_TICK_JOB, data: {} },
    );
  }

  async process(job: Job): Promise<void> {
    if (job.name === HEARTBEAT_TICK_JOB) await this.runTick();
  }

  async runTick(): Promise<void> {
    const orgs = await this.prisma.organization.findMany({
      where: { heartbeatEnabled: true },
      select: { id: true },
    });
    for (const org of orgs) {
      try {
        const res = await this.heartbeat.propose(org.id);
        if (res.ok) this.logger.log(`Heartbeat proposed for ${org.id}: ${res.cycleId}`);
      } catch (err) {
        this.logger.warn(`Heartbeat tick failed for ${org.id}: ${(err as Error).message}`);
      }
    }
  }
}
