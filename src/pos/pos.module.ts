import { Module } from '@nestjs/common';
import { ApiKeysModule } from 'src/api-keys/api-keys.module';
import { DispatchModule } from 'src/dispatch/dispatch.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { OrderEventsModule } from 'src/order-events/order-events.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { PosController } from './pos.controller';
import { PosMenuService } from './pos-menu.service';
import { PosService } from './pos.service';

@Module({
  imports: [PrismaModule, ApiKeysModule, DispatchModule, NotificationsModule, OrderEventsModule, RealtimeModule],
  controllers: [PosController],
  providers: [PosService, PosMenuService],
})
export class PosModule {}
