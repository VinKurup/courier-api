import { Controller, DefaultValuePipe, Get, ParseIntPipe, Query } from '@nestjs/common';
import { Public } from 'src/auth/public.decorator';
import { ReviewsService } from './reviews.service';

const MAX_SHOWCASE = 10;

/**
 * Public, unauthenticated showcase read for the storefront `reviews` section.
 * Host-resolved like GET /storefronts/by-host. Caps the list — this is a
 * showcase, not a paginated archive.
 */
@Controller('storefronts')
export class ReviewsPublicController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get('reviews')
  @Public()
  async byHost(
    @Query('host') host: string,
    @Query('limit', new DefaultValuePipe(MAX_SHOWCASE), ParseIntPipe) limit: number,
  ) {
    const capped = Math.min(Math.max(limit, 1), MAX_SHOWCASE);
    const reviews = await this.reviews.listPublicByHost(host ?? '', capped);
    return { reviews };
  }

  @Get('review-reward')
  @Public()
  async reviewReward(@Query('host') host: string) {
    const label = await this.reviews.getActiveReviewRewardLabel(host ?? '');
    return { label };
  }

  @Get('resolve-review-token')
  @Public()
  async resolveReviewToken(@Query('t') t: string) {
    return { orderId: this.reviews.resolveOrderToken(t ?? '') };
  }
}
