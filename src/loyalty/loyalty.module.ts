import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { LoyaltyService } from './loyalty.service';
import { LoyaltyComposerService } from './loyalty-composer.service';
import { LoyaltyController } from './loyalty.controller';

@Module({
  imports: [PrismaModule],
  controllers: [LoyaltyController],
  providers: [LoyaltyService, LoyaltyComposerService],
  exports: [LoyaltyService],
})
export class LoyaltyModule {}
