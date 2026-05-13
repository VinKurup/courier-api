import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { IngestionModule } from 'src/storefronts/ingestion/ingestion.module';
import { MenuExtractorService } from './menu-extractor.service';
import { MenuIngestionService } from './menu-ingestion.service';

@Module({
  imports: [PrismaModule, IngestionModule],
  providers: [MenuExtractorService, MenuIngestionService],
  exports: [MenuIngestionService],
})
export class MenuIngestionModule {}
