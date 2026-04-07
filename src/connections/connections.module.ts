import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueuesModule } from 'src/queues/queues.module';
import { RestaurantsModule } from 'src/restaurants/restaurants.module';
import { ConnectionsController } from './connections.controller';
import { ConnectionsService } from './connections.service';
import { ConnectionsProcessor } from './connections.processor';

const role = process.env.ROLE ?? 'all';

@Module({
  imports: [PrismaModule, QueuesModule, RestaurantsModule],
  controllers: [ConnectionsController],
  providers: [ConnectionsService, ...(role === 'api' ? [] : [ConnectionsProcessor])],
  exports: [ConnectionsService],
})
export class ConnectionsModule {}
