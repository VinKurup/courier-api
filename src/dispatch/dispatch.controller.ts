import { Controller, Get, Post, Body, Param, Req, Query, BadRequestException, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { DispatchService } from './dispatch.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { Public } from 'src/auth/public.decorator';
import { RestaurantsService } from 'src/restaurants/restaurants.service';
import { OrderStatus } from 'src/generated/prisma/client';

@Controller()
export class DispatchController {
  constructor(
    private readonly dispatchService: DispatchService,
    private readonly restaurantsService: RestaurantsService,
  ) {}

  /** Get a delivery fee quote (called from storefront checkout — no auth) */
  @Get('delivery/quote')
  @Public()
  async getDeliveryQuote(
    @Query('restaurantId') restaurantId: string,
    @Query('address') address: string,
    @Query('lat') lat: string,
    @Query('lng') lng: string,
    @Query('subtotalInCents') subtotalInCents: string,
    @Query('phone') phone: string,
  ) {
    if (!restaurantId || !address || !lat || !lng || !subtotalInCents || !phone) {
      throw new BadRequestException('restaurantId, address, lat, lng, subtotalInCents, and phone are required');
    }
    return this.dispatchService.getDeliveryQuote(
      restaurantId,
      address,
      Number(lat),
      Number(lng),
      Number(subtotalInCents),
      phone,
    );
  }

  /** Create a new order (called from customer ordering page — no auth) */
  @Post('orders')
  @Public()
  createOrder(@Body() dto: CreateOrderDto) {
    return this.dispatchService.createOrder(dto);
  }

  /** Get orders for a restaurant (restaurant dashboard) */
  @Get('restaurants/:restaurantId/orders')
  async getOrders(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Query('status') status?: OrderStatus,
  ) {
    const restaurant = await this.restaurantsService.findOne(restaurantId, req.organization!.id);
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    return this.dispatchService.getOrdersByRestaurant(restaurantId, status);
  }
}
