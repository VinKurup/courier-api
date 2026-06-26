import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueuesModule } from 'src/queues/queues.module';
import { AttributionModule } from 'src/attribution/attribution.module';
import { HeartbeatTriggerService } from './heartbeat-trigger.service';
import { HeartbeatEditorialService } from './heartbeat-editorial.service';
import { HeartbeatService } from './heartbeat.service';
import { HeartbeatProcessor } from './heartbeat.processor';
import { HeartbeatAdminController } from './heartbeat-admin.controller';

/**
 * QueuesModule registers (and exports) every BullMQ queue, so @InjectQueue for
 * both HEARTBEAT_QUEUE (the daily-tick processor) and NOTIFICATION_QUEUE (the
 * per-recipient send fan-out in HeartbeatService) resolves from this one import.
 */
@Module({
  imports: [PrismaModule, QueuesModule, AttributionModule],
  controllers: [HeartbeatAdminController],
  providers: [
    HeartbeatTriggerService,
    HeartbeatEditorialService,
    HeartbeatService,
    HeartbeatProcessor,
  ],
  exports: [HeartbeatService],
})
export class HeartbeatModule {}
