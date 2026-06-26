import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { BullBoardModule } from '@bull-board/nestjs';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import basicAuth from 'express-basic-auth';

export const DISPATCH_QUEUE = 'dispatch';
export const SYNC_QUEUE = 'sync-engine';
export const NOTIFICATION_QUEUE = 'notifications';
export const STOREFRONT_MAINTENANCE_QUEUE = 'storefront-maintenance';
export const CONTENT_QUEUE = 'content';
export const HEARTBEAT_QUEUE = 'heartbeat';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        connection: { url: configService.get<string>('QUEUE_URL') },
      }),
    }),
    BullBoardModule.forRoot({
      route: '/queues',
      adapter: ExpressAdapter,
      middleware: basicAuth({
        challenge: true,
        users: { admin: 'VolatilityLabs2026' },
      }),
    }),
    BullModule.registerQueue({
      name: DISPATCH_QUEUE,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 500 },
      },
    }),
    BullBoardModule.forFeature({ name: DISPATCH_QUEUE, adapter: BullMQAdapter }),
    BullModule.registerQueue({
      name: SYNC_QUEUE,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 500 },
      },
    }),
    BullBoardModule.forFeature({ name: SYNC_QUEUE, adapter: BullMQAdapter }),
    BullModule.registerQueue({
      name: NOTIFICATION_QUEUE,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 500 },
      },
    }),
    BullBoardModule.forFeature({ name: NOTIFICATION_QUEUE, adapter: BullMQAdapter }),
    BullModule.registerQueue({
      name: STOREFRONT_MAINTENANCE_QUEUE,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { count: 50 },
        removeOnFail: { count: 50 },
      },
    }),
    BullBoardModule.forFeature({ name: STOREFRONT_MAINTENANCE_QUEUE, adapter: BullMQAdapter }),
    BullModule.registerQueue({
      name: CONTENT_QUEUE,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 500 },
      },
    }),
    BullBoardModule.forFeature({ name: CONTENT_QUEUE, adapter: BullMQAdapter }),
    BullModule.registerQueue({
      name: HEARTBEAT_QUEUE,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 500 },
      },
    }),
    BullBoardModule.forFeature({ name: HEARTBEAT_QUEUE, adapter: BullMQAdapter }),
  ],
  exports: [BullModule],
})
export class QueuesModule {}
