import { BadRequestException, Body, Controller, Get, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { BridgedShopperAuth } from 'src/auth/bridged-shopper-auth.decorator';
import { ReviewsService } from './reviews.service';
import { CreateReviewDto } from './dto/create-review.dto';

/**
 * Storefront-side review actions, authed via the bridge cookie (same pattern as
 * ShopperBridgedController). Sign-in is required to reach these — that is the
 * verification spine for verified-purchase reviews.
 */
@Controller('reviews')
export class ReviewsBridgedController {
  constructor(private readonly reviews: ReviewsService) {}

  /** Orders the signed-in shopper may review at this storefront's org. */
  @Get('eligible-orders')
  @BridgedShopperAuth()
  async eligibleOrders(@Req() req: Request) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.reviews.getEligibleOrders(session.shopperId, session.organizationId);
  }

  /** Submit a review for one of the shopper's received orders. */
  @Post()
  @BridgedShopperAuth()
  async create(@Req() req: Request, @Body() dto: CreateReviewDto) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.reviews.createReview(session.shopperId, session.organizationId, dto);
  }
}
