import { BadRequestException, Body, Controller, Get, Param, Patch, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { Roles } from 'src/auth/roles.decorator';
import { ReviewStatus } from '../generated/prisma/client';
import { ReviewsService } from './reviews.service';

class SetReviewStatusDto {
  @IsIn([ReviewStatus.PUBLISHED, ReviewStatus.HIDDEN])
  status: ReviewStatus;
}

/**
 * Operator (restaurant dashboard) review moderation. Auth + org resolution
 * follow the same pattern as the other dashboard controllers
 * (coupons.controller.ts): the global guard enforces `@Roles('org:admin')` and
 * the org is read off `req.organization`.
 */
@ApiTags('reviews')
@Controller('reviews/moderation')
@Roles('org:admin')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  /** Reviews held for moderation at the operator's org. */
  @Get('pending')
  @ApiOperation({ summary: 'List reviews pending moderation (admin only)' })
  async pending(@Req() req: Request) {
    const orgId = req.organization?.id;
    if (!orgId) throw new BadRequestException('No organization on request');
    return this.reviews.listPendingForOrg(orgId);
  }

  /** Publish or hide a review. */
  @Patch(':id')
  @ApiOperation({ summary: 'Publish or hide a review (admin only)' })
  async setStatus(@Req() req: Request, @Param('id') id: string, @Body() dto: SetReviewStatusDto) {
    const orgId = req.organization?.id;
    if (!orgId) throw new BadRequestException('No organization on request');
    return this.reviews.setStatus(orgId, id, dto.status);
  }
}
