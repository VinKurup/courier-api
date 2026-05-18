import { Controller, Get, NotFoundException, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AnalyticsService, AnalyticsSummary } from './analytics.service';
import { RestaurantsService } from 'src/restaurants/restaurants.service';
import { Roles } from 'src/auth/roles.decorator';

@Controller('restaurants/:restaurantId/analytics')
export class AnalyticsController {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly restaurants: RestaurantsService,
  ) {}

  /** Dashboard home stats. Admin-only — revenue isn't floor information. */
  @Get('summary')
  @Roles('org:admin')
  async getSummary(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
  ): Promise<AnalyticsSummary> {
    const restaurant = await this.restaurants.findOne(restaurantId, req.organization!.id);
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    return this.analytics.getSummary(restaurantId, restaurant.timezone);
  }
}
