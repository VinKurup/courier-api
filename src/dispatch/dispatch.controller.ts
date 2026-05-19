import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Req,
  Query,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import type { Request } from 'express';
import { DispatchService } from './dispatch.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { Public } from 'src/auth/public.decorator';
import { AuthService } from 'src/auth/auth.service';
import { RestaurantsService } from 'src/restaurants/restaurants.service';
import { OrderStatus } from 'src/generated/prisma/client';

@Controller()
export class DispatchController {
  private readonly logger = new Logger(DispatchController.name);

  constructor(
    private readonly dispatchService: DispatchService,
    private readonly restaurantsService: RestaurantsService,
    private readonly authService: AuthService,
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

  /**
   * Create a new order (called from customer ordering page).
   * Public endpoint, but optionally accepts a shopper Clerk JWT — if present
   * and valid, links the order's `Customer` row to the shopper's `accountId`
   * so loyalty accrues. Invalid/absent token = guest checkout.
   *
   * This path dispatches to DoorDash immediately — it's the cash-on-delivery /
   * sandbox flow. The Stripe-gated path lives at `POST /v1/payments/checkout`
   * and defers dispatch to the Stripe webhook.
   */
  @Post('orders')
  @Public()
  async createOrder(@Req() req: Request, @Body() dto: CreateOrderDto) {
    const auth = req.headers.authorization;
    let accountId: string | undefined;
    if (auth?.startsWith('Bearer ')) {
      try {
        const shopper = await this.authService.verifyShopperToken(auth.slice(7));
        accountId = shopper.id;
      } catch {
        this.logger.debug('Bearer token on order create is not a valid shopper token; treating as guest');
      }
    }
    const order = await this.dispatchService.createOrder(dto, { accountId });
    await this.dispatchService.dispatchOrder(order.id);
    return order;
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

  /**
   * Mark a pickup order as ready. Triggers the customer "your order is ready"
   * email. PICKUP-only — delivery orders move to PICKED_UP via DoorDash
   * webhook, not via this button.
   */
  @Post('orders/:orderId/mark-ready')
  async markReady(@Req() req: Request, @Param('orderId') orderId: string) {
    return this.dispatchService.markOrderReady(orderId, req.organization!.id);
  }
}
