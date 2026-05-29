import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueuesModule } from 'src/queues/queues.module';
import { NewsletterComposerService } from './newsletter-composer.service';
import { NewslettersService } from './newsletters.service';
import { NewslettersController } from './newsletters.controller';

@Module({
  imports: [PrismaModule, QueuesModule],
  controllers: [NewslettersController],
  providers: [NewsletterComposerService, NewslettersService],
})
export class NewslettersModule {}
