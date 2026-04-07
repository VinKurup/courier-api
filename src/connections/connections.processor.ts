import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { ConnectionsService } from './connections.service';

export interface SyncJobData {
  connectionId: string;
}

@Processor('sync-engine', { concurrency: 2 })
export class ConnectionsProcessor extends WorkerHost {
  private readonly logger = new Logger(ConnectionsProcessor.name);

  constructor(private readonly connectionsService: ConnectionsService) {
    super();
  }

  async process(job: Job<SyncJobData>): Promise<void> {
    switch (job.name) {
      case 'sync':
        await this.connectionsService.syncConnection(job.data.connectionId);
        break;
      default:
        this.logger.warn(`Unknown job name: ${job.name}`);
    }
  }
}
