import { Module, forwardRef } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { DispatchModule } from 'src/dispatch/dispatch.module';
import { AuthModule } from 'src/auth/auth.module';
import { LoyaltyModule } from 'src/loyalty/loyalty.module';
import { OrderEventsModule } from 'src/order-events/order-events.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';

@Module({
  imports: [
    PrismaModule,
    forwardRef(() => DispatchModule),
    AuthModule,
    LoyaltyModule,
    OrderEventsModule,
    RealtimeModule,
    RestaurantsModule,
  ],
  controllers: [PaymentsController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
