import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { LoyaltyModule } from 'src/loyalty/loyalty.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { UberDirectService } from './uber-direct.service';

@Module({
  imports: [PrismaModule, LoyaltyModule, RealtimeModule],
  providers: [UberDirectService],
  exports: [UberDirectService],
})
export class UberDirectModule {}
