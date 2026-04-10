import { Module } from '@nestjs/common';
import { AllowedDriversService } from './allowed-drivers.service';
import { AllowedDriversController } from './allowed-drivers.controller';
import { PrismaModule } from 'src/prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [AllowedDriversController],
  providers: [AllowedDriversService],
  exports: [AllowedDriversService],
})
export class AllowedDriversModule {}
