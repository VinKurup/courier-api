import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { DispatchService } from './dispatch.service';
import { DISPATCH_QUEUE } from 'src/queues/queues.module';

const EXPIRE_POS_ORDERS_JOB = 'expire-pos-orders';

@Processor(DISPATCH_QUEUE)
export class DispatchProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(DispatchProcessor.name);

  constructor(
    @InjectQueue(DISPATCH_QUEUE) private readonly queue: Queue,
    private readonly dispatchService: DispatchService,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      EXPIRE_POS_ORDERS_JOB,
      { every: 60_000 },
      // Don't keep finished runs, or they push the courier jobs out of the queue's history.
      { name: EXPIRE_POS_ORDERS_JOB, data: {}, opts: { removeOnComplete: true } },
    );
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case 'create-delivery':
        await this.dispatchService.createCourierDelivery(job.data.orderId);
        break;
      case EXPIRE_POS_ORDERS_JOB:
        await this.dispatchService.cancelExpiredPosOrders();
        break;
      default:
        this.logger.warn(`Unknown job type: ${job.name}`);
    }
  }
}
