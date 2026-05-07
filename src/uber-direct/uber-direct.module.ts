import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { UberDirectService } from './uber-direct.service';

@Module({
  imports: [PrismaModule],
  providers: [UberDirectService],
  exports: [UberDirectService],
})
export class UberDirectModule {}
