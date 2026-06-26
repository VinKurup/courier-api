import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueuesModule } from 'src/queues/queues.module';
import { LoyaltyModule } from 'src/loyalty/loyalty.module';
import { AttributionModule } from 'src/attribution/attribution.module';
import { ResendClient } from './resend.client';
import { EmailService } from './email.service';
import { NotificationsProcessor } from './notifications.processor';
import { UnsubscribeController } from './unsubscribe.controller';
import { ResendWebhooksController } from './resend-webhooks.controller';

@Module({
  imports: [PrismaModule, QueuesModule, LoyaltyModule, AttributionModule],
  controllers: [UnsubscribeController, ResendWebhooksController],
  providers: [ResendClient, EmailService, NotificationsProcessor],
  exports: [EmailService, ResendClient],
})
export class NotificationsModule {}
