import { Module } from '@nestjs/common';
import { DispatchService } from './dispatch.service';
import { DispatchController } from './dispatch.controller';
import { DispatchProcessor } from './dispatch.processor';
import { PrismaModule } from 'src/prisma/prisma.module';
import { DriversModule } from 'src/drivers/drivers.module';
import { QueuesModule } from 'src/queues/queues.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { DoorDashModule } from 'src/doordash/doordash.module';

@Module({
  imports: [PrismaModule, DriversModule, QueuesModule, RestaurantsModule, DoorDashModule],
  controllers: [DispatchController],
  providers: [DispatchService, DispatchProcessor],
  exports: [DispatchService],
})
export class DispatchModule {}
