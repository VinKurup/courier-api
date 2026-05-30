import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { LoyaltyModule } from 'src/loyalty/loyalty.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { DoorDashService } from './doordash.service';

@Module({
  imports: [PrismaModule, LoyaltyModule, NotificationsModule, RealtimeModule],
  providers: [DoorDashService],
  exports: [DoorDashService],
})
export class DoorDashModule {}
