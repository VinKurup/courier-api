import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AttributionController } from './attribution.controller';
import { AttributionService } from './attribution.service';
import { AttributionTokenService } from './attribution-token.service';

@Module({
  imports: [PrismaModule],
  controllers: [AttributionController],
  providers: [AttributionService, AttributionTokenService],
  exports: [AttributionService],
})
export class AttributionModule {}
