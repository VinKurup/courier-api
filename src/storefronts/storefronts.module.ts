import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { StorefrontsController } from './storefronts.controller';
import { StorefrontsService } from './storefronts.service';
import { CustomDomainService } from './custom-domain.service';

@Module({
  imports: [PrismaModule, RestaurantsModule],
  controllers: [StorefrontsController],
  providers: [StorefrontsService, CustomDomainService],
  exports: [StorefrontsService, CustomDomainService],
})
export class StorefrontsModule {}
