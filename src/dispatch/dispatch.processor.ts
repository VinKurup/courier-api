import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DispatchService, EXPIRE_ORDER_JOB } from './dispatch.service';
import { DISPATCH_QUEUE } from 'src/queues/queues.module';

@Processor(DISPATCH_QUEUE)
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);

  constructor(private readonly dispatchService: DispatchService) {
    super();
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case 'create-delivery':
        await this.dispatchService.createCourierDelivery(job.data.orderId);
        break;
      case EXPIRE_ORDER_JOB:
        await this.dispatchService.cancelUnacceptedOrder(job.data.orderId);
        break;
      default:
        this.logger.warn(`Unknown job type: ${job.name}`);
    }
  }
}
