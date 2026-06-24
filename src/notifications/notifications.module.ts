import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueuesModule } from 'src/queues/queues.module';
import { LoyaltyModule } from 'src/loyalty/loyalty.module';
import { ResendClient } from './resend.client';
import { EmailService } from './email.service';
import { TwilioClient } from './twilio.client';
import { SmsService } from './sms.service';
import { NotificationsProcessor } from './notifications.processor';
import { UnsubscribeController } from './unsubscribe.controller';
import { ResendWebhooksController } from './resend-webhooks.controller';
import { TwilioWebhooksController } from './twilio-webhooks.controller';

@Module({
  imports: [PrismaModule, QueuesModule, LoyaltyModule],
  controllers: [UnsubscribeController, ResendWebhooksController, TwilioWebhooksController],
  providers: [ResendClient, EmailService, TwilioClient, SmsService, NotificationsProcessor],
  exports: [EmailService, ResendClient, SmsService],
})
export class NotificationsModule {}
