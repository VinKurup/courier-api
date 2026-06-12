import { Module } from '@nestjs/common';
import { QueuesModule } from 'src/queues/queues.module';
import { ContentTokenService } from './content-token.service';
import { ShotstackClient } from './shotstack.client';

@Module({
  imports: [QueuesModule],
  controllers: [],
  providers: [ContentTokenService, ShotstackClient],
  exports: [ContentTokenService, ShotstackClient],
})
export class ContentModule {}
