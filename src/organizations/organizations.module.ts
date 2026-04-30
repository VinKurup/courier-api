import { Module } from '@nestjs/common';
import { OrganizationsService } from './organizations.service';
import { OrganizationsController } from './organizations.controller';
import { BrandController } from './brand.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { StorageModule } from 'src/storage/storage.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';

@Module({
  imports: [PrismaModule, StorageModule, RestaurantsModule],
  controllers: [OrganizationsController, BrandController],
  providers: [OrganizationsService],
  exports: [OrganizationsService],
})
export class OrganizationsModule {}
