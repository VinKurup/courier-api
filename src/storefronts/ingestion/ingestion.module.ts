import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { UploadsModule } from 'src/uploads/uploads.module';
import { CrawlerService } from './crawler.service';
import { ExtractorService } from './extractor.service';
import { MapperService } from './mapper.service';
import { IngestionService } from './ingestion.service';

@Module({
  imports: [PrismaModule, UploadsModule],
  providers: [CrawlerService, ExtractorService, MapperService, IngestionService],
  exports: [IngestionService, CrawlerService],
})
export class IngestionModule {}
