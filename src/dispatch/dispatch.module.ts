import { Module, forwardRef } from '@nestjs/common';
import { DispatchService } from './dispatch.service';
import { DispatchController } from './dispatch.controller';
import { DispatchProcessor } from './dispatch.processor';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueuesModule } from 'src/queues/queues.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { DoorDashModule } from 'src/doordash/doordash.module';
import { UberDirectModule } from 'src/uber-direct/uber-direct.module';
import { AuthModule } from 'src/auth/auth.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { LoyaltyModule } from 'src/loyalty/loyalty.module';
import { CouponsModule } from 'src/coupons/coupons.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { OrderEventsModule } from 'src/order-events/order-events.module';
import { PaymentsModule } from 'src/payments/payments.module';
import { AttributionModule } from '../attribution/attribution.module';

@Module({
  imports: [
    PrismaModule,
    AttributionModule,
    QueuesModule,
    RestaurantsModule,
    DoorDashModule,
    UberDirectModule,
    AuthModule,
    NotificationsModule,
    LoyaltyModule,
    CouponsModule,
    RealtimeModule,
    OrderEventsModule,
    forwardRef(() => PaymentsModule),
  ],
  controllers: [DispatchController],
  providers: [DispatchService, DispatchProcessor],
  exports: [DispatchService],
})
export class DispatchModule {}
