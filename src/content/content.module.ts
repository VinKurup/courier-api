import { Module } from '@nestjs/common';
import { QueuesModule } from 'src/queues/queues.module';
import { ContentTokenService } from './content-token.service';

@Module({
  imports: [QueuesModule],
  controllers: [],
  providers: [ContentTokenService],
  exports: [ContentTokenService],
})
export class ContentModule {}
