import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DispatchService } from './dispatch.service';
import { DISPATCH_QUEUE } from 'src/queues/queues.module';

@Processor(DISPATCH_QUEUE)
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);

  constructor(private readonly dispatchService: DispatchService) {
    super();
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case 'assign':
        await this.dispatchService.assignOrder(job.data.orderId);
        break;
      case 'timeout':
        await this.dispatchService.handleTimeout(job.data.assignmentId, job.data.orderId);
        break;
      default:
        this.logger.warn(`Unknown job type: ${job.name}`);
    }
  }
}
