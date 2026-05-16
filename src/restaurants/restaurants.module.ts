import { Module } from '@nestjs/common';
import { RestaurantsService } from './restaurants.service';
import { RestaurantsController } from './restaurants.controller';
import { RestaurantAvailabilityService } from './restaurant-availability.service';
import { PrismaModule } from 'src/prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [RestaurantsController],
  providers: [RestaurantsService, RestaurantAvailabilityService],
  exports: [RestaurantsService, RestaurantAvailabilityService],
})
export class RestaurantsModule {}
