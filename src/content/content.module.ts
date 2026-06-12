import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { StorageModule } from 'src/storage/storage.module';
import { QueuesModule } from 'src/queues/queues.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { ContentTokenService } from './content-token.service';
import { ShotstackClient } from './shotstack.client';
import { ContentRenderService } from './content-render.service';
import { ContentRenderProcessor } from './content-render.processor';
import { ContentWebhookController } from './content-webhook.controller';
import { ContentAdminController } from './content-admin.controller';
import { ContentEditorialService } from './content-editorial.service';
import { ContentIntakeService } from './content-intake.service';
import { ContentIntakeController } from './content-intake.controller';

@Module({
  imports: [PrismaModule, StorageModule, QueuesModule, NotificationsModule],
  controllers: [ContentWebhookController, ContentAdminController, ContentIntakeController],
  providers: [ContentTokenService, ShotstackClient, ContentRenderService, ContentRenderProcessor, ContentEditorialService, ContentIntakeService],
  exports: [ContentTokenService, ContentRenderService, ContentEditorialService],
})
export class ContentModule {}
