import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueuesModule } from 'src/queues/queues.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { StorefrontsController } from './storefronts.controller';
import { StorefrontsService } from './storefronts.service';
import { CustomDomainService } from './custom-domain.service';
import { CarouselCleanupProcessor } from './carousel-cleanup.processor';

@Module({
  imports: [PrismaModule, RestaurantsModule, QueuesModule],
  controllers: [StorefrontsController],
  providers: [StorefrontsService, CustomDomainService, CarouselCleanupProcessor],
  exports: [StorefrontsService, CustomDomainService],
})
export class StorefrontsModule {}
