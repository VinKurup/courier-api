import { Module } from '@nestjs/common';
import { QueuesModule } from 'src/queues/queues.module';

@Module({
  imports: [QueuesModule],
  controllers: [],
  providers: [],
  exports: [],
})
export class ContentModule {}
