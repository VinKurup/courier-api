import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AuthModule } from 'src/auth/auth.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { ReservationsService } from './reservations.service';
import { BucketsService } from './buckets.service';
import { AvailabilityService } from './availability.service';
import { ReservationComposerService } from './reservation-composer.service';
import { ReservationsController } from './reservations.controller';
import { BucketsController } from './buckets.controller';
import { PublicReservationsController } from './public-reservations.controller';

@Module({
  imports: [PrismaModule, AuthModule, RestaurantsModule, NotificationsModule, RealtimeModule],
  controllers: [ReservationsController, BucketsController, PublicReservationsController],
  providers: [ReservationsService, BucketsService, AvailabilityService, ReservationComposerService],
  exports: [ReservationsService, AvailabilityService],
})
export class ReservationsModule {}
