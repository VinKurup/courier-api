import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { OperatingExceptionsComposerService } from './operating-exceptions-composer.service';
import { OperatingExceptionsController } from './operating-exceptions.controller';

@Module({
  imports: [PrismaModule, RestaurantsModule],
  controllers: [OperatingExceptionsController],
  providers: [OperatingExceptionsComposerService],
})
export class OperatingExceptionsModule {}
