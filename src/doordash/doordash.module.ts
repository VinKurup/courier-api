import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { DoorDashService } from './doordash.service';

@Module({
  imports: [PrismaModule],
  providers: [DoorDashService],
  exports: [DoorDashService],
})
export class DoorDashModule {}
