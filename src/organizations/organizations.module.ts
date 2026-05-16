import { Module } from '@nestjs/common';
import { OrganizationsService } from './organizations.service';
import { OrganizationsController } from './organizations.controller';
import { BrandController } from './brand.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { StorageModule } from 'src/storage/storage.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { StorefrontsModule } from 'src/storefronts/storefronts.module';
import { IngestionModule } from 'src/storefronts/ingestion/ingestion.module';

@Module({
  imports: [PrismaModule, StorageModule, RestaurantsModule, StorefrontsModule, IngestionModule],
  controllers: [OrganizationsController, BrandController],
  providers: [OrganizationsService],
  exports: [OrganizationsService],
})
export class OrganizationsModule {}
