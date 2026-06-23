import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { ReviewsService } from './reviews.service';
import { ReviewsBridgedController } from './reviews-bridged.controller';
import { ReviewsPublicController } from './reviews-public.controller';
import { ReviewsController } from './reviews.controller';

@Module({
  imports: [PrismaModule],
  controllers: [ReviewsBridgedController, ReviewsPublicController, ReviewsController],
  providers: [ReviewsService],
  exports: [ReviewsService],
})
export class ReviewsModule {}
