import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AuthModule } from 'src/auth/auth.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { ReservationsService } from './reservations.service';
import { TablesService } from './tables.service';
import { AvailabilityService } from './availability.service';
import { ReservationsController } from './reservations.controller';
import { TablesController } from './tables.controller';
import { PublicReservationsController } from './public-reservations.controller';

@Module({
  imports: [PrismaModule, AuthModule, RestaurantsModule],
  controllers: [ReservationsController, TablesController, PublicReservationsController],
  providers: [ReservationsService, TablesService, AvailabilityService],
  exports: [ReservationsService, AvailabilityService],
})
export class ReservationsModule {}
