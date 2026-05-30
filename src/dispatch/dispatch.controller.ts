import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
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
import { CancelOrderDto } from './dto/cancel-order.dto';
import { RemoveOrderItemDto } from './dto/remove-order-item.dto';
import { UpdateOrderItemDto } from './dto/update-order-item.dto';
import { OrderEventsService } from 'src/order-events/order-events.service';
import { Public } from 'src/auth/public.decorator';
import { Roles } from 'src/auth/roles.decorator';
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
    private readonly orderEvents: OrderEventsService,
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

  /** Get orders for a restaurant (restaurant dashboard, legacy) */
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
   * The live operator queue: in-flight orders (any date) plus terminal
   * orders from today (restaurant-local midnight). Bounded by a single
   * day's volume — no pagination here.
   */
  @Get('restaurants/:restaurantId/orders/today')
  async getTodayOrders(@Req() req: Request, @Param('restaurantId') restaurantId: string) {
    const restaurant = await this.restaurantsService.findOne(restaurantId, req.organization!.id);
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    return this.dispatchService.getTodayOrders(restaurantId);
  }

  /**
   * Prior-day terminal orders, cursor-paginated. The only paginated surface
   * in this controller.
   */
  @Get('restaurants/:restaurantId/orders/history')
  async getOrderHistory(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const restaurant = await this.restaurantsService.findOne(restaurantId, req.organization!.id);
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    return this.dispatchService.getOrderHistory(restaurantId, {
      cursor: cursor || undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
    });
  }

  /**
   * Mark a pickup order as ready. Triggers the customer "your order is ready"
   * email. PICKUP-only — delivery orders move to PICKED_UP via DoorDash
   * webhook, not via this button.
   */
  @Post('orders/:orderId/mark-ready')
  async markReady(@Req() req: Request, @Param('orderId') orderId: string) {
    return this.dispatchService.markOrderReady(orderId, req.organization!.id, req.user?.id);
  }

  /**
   * Mark a pickup order as picked up by the customer (true terminal). No
   * customer notification — this is the operator clearing the order off the
   * counter. PICKUP-only; delivery orders reach PICKED_UP via courier webhook.
   */
  @Post('orders/:orderId/mark-picked-up')
  async markPickedUp(@Req() req: Request, @Param('orderId') orderId: string) {
    return this.dispatchService.markOrderPickedUp(orderId, req.organization!.id, req.user?.id);
  }

  /**
   * Operator-initiated cancel. org:admin only — cancel can move money (via
   * the refund composition) and coordinates with the courier, so it's gated
   * by role and recorded with the acting operator + reason on the order and
   * in OrderEvent.
   */
  @Post('orders/:orderId/cancel')
  @Roles('org:admin')
  async cancelOrder(
    @Req() req: Request,
    @Param('orderId') orderId: string,
    @Body() dto: CancelOrderDto,
  ) {
    return this.dispatchService.cancelOrder(orderId, req.organization!.id, {
      reason: dto.reason,
      refundMode: dto.refundMode,
      refundAmountInCents: dto.refundAmountInCents,
      operatorId: req.user?.id,
    });
  }

  /**
   * Remove a line item from an order. Refunds the line's value (plus
   * proportional tax) when the order is Stripe-refundable. Only allowed
   * before the kitchen marks ready. org:admin only.
   */
  @Delete('orders/:orderId/items/:itemId')
  @Roles('org:admin')
  async removeOrderItem(
    @Req() req: Request,
    @Param('orderId') orderId: string,
    @Param('itemId') itemId: string,
    @Body() dto: RemoveOrderItemDto,
  ) {
    return this.dispatchService.removeOrderItem(orderId, itemId, req.organization!.id, {
      reason: dto.reason,
      operatorId: req.user?.id,
    });
  }

  /**
   * Edit a line item — quantity reduction and/or notes. Quantity increases
   * are rejected (would need a new charge against an already-captured
   * PaymentIntent). org:admin only.
   */
  @Patch('orders/:orderId/items/:itemId')
  @Roles('org:admin')
  async updateOrderItem(
    @Req() req: Request,
    @Param('orderId') orderId: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateOrderItemDto,
  ) {
    return this.dispatchService.updateOrderItem(orderId, itemId, req.organization!.id, {
      quantity: dto.quantity,
      notes: dto.notes,
      reason: dto.reason,
      operatorId: req.user?.id,
    });
  }

  /**
   * Chronological audit timeline for an order — every status change, refund,
   * cancel, and item edit recorded against this order. Returns raw `actorId`
   * (Clerk user id) on each row; the UI renders operator-name resolution
   * separately (deferred).
   */
  @Get('orders/:orderId/events')
  async getOrderEvents(@Req() req: Request, @Param('orderId') orderId: string) {
    return this.orderEvents.listForOrder(orderId, req.organization!.id);
  }
}
