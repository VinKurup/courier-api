import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { Order, OrderStatus, OrderType, DeliveryOffsetMode, Restaurant } from 'src/generated/prisma/client';
import { CreateOrderDto } from './dto/create-order.dto';
import { DISPATCH_QUEUE } from 'src/queues/queues.module';
import { DoorDashService } from 'src/doordash/doordash.service';
import { UberDirectService } from 'src/uber-direct/uber-direct.service';
import { EmailService } from 'src/notifications/email.service';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { CouponRedemptionService } from 'src/coupons/coupon-redemption.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { computeTaxInCents, taxRateForRestaurant } from 'src/tax/canadian-tax';

/**
 * Active courier provider, selected at boot via `COURIER_PROVIDER` env var.
 * Defaults to DoorDash so existing deployments keep working unchanged. Set
 * `COURIER_PROVIDER=uber_direct` to route quotes/dispatches through Uber Direct
 * (the unblocker while DoorDash partnership approval is pending).
 *
 * Both providers expose the same surface (getQuote / createDelivery), so
 * DispatchService stays provider-agnostic; only the picked instance differs.
 */
type CourierProvider = 'doordash' | 'uber_direct';
type CourierService = Pick<DoorDashService, 'getQuote' | 'createDelivery'>;

export interface DeliveryQuoteResult {
  available: boolean;
  /** What we owe DoorDash for this delivery. */
  courierCostInCents: number;
  /** What the customer pays at checkout, after the restaurant's offset policy. */
  customerDeliveryLineInCents: number;
  etaMinutes: number;
  distanceKm: number;
  /** Returned only when not available, to render a UX message. */
  reason?: 'delivery_disabled' | 'out_of_range' | 'courier_unavailable';
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);
  private readonly courierProvider: CourierProvider;

  constructor(
    private prisma: PrismaService,
    private doorDashService: DoorDashService,
    private uberDirectService: UberDirectService,
    private email: EmailService,
    private loyalty: LoyaltyService,
    private couponRedemption: CouponRedemptionService,
    private realtime: RealtimeService,
    @InjectQueue(DISPATCH_QUEUE) private dispatchQueue: Queue,
  ) {
    const raw = (process.env.COURIER_PROVIDER ?? 'doordash').toLowerCase();
    if (raw !== 'doordash' && raw !== 'uber_direct') {
      this.logger.warn(`Unknown COURIER_PROVIDER=${raw}; falling back to doordash.`);
      this.courierProvider = 'doordash';
    } else {
      this.courierProvider = raw;
    }
    this.logger.log(`Courier provider: ${this.courierProvider}`);
  }

  /** Resolve the active courier (uber_direct or doordash) for quotes/dispatch. */
  private courier(): CourierService {
    return this.courierProvider === 'uber_direct' ? this.uberDirectService : this.doorDashService;
  }

  /**
   * Get a delivery fee quote from DoorDash and apply the restaurant's offset policy
   * to compute the customer-facing delivery line.
   */
  async getDeliveryQuote(
    restaurantId: string,
    deliveryAddress: string,
    deliveryLat: number,
    deliveryLng: number,
    subtotalInCents: number,
    dropoffPhoneNumber: string,
  ): Promise<DeliveryQuoteResult> {
    const restaurant = await this.prisma.restaurant.findUnique({ where: { id: restaurantId } });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    if (!restaurant.deliveryEnabled) {
      return this.unavailable('delivery_disabled', 0);
    }

    let quote;
    try {
      quote = await this.courier().getQuote({
        externalDeliveryId: `quote_${restaurantId}_${Date.now()}`,
        pickupAddress: this.buildAddress(restaurant),
        dropoffAddress: deliveryAddress,
        pickupPhoneNumber: restaurant.phone,
        dropoffPhoneNumber,
        orderValueInCents: subtotalInCents,
      });
    } catch (err) {
      this.logger.warn(
        `Courier (${this.courierProvider}) quote failed for restaurant ${restaurantId}: ${(err as Error).message}`,
      );
      const reason: NonNullable<DeliveryQuoteResult['reason']> = /out.of.range|too far|outside/i.test(
        (err as Error).message,
      )
        ? 'out_of_range'
        : 'courier_unavailable';
      return this.unavailable(reason, 0);
    }

    const customerDeliveryLineInCents = applyOffsetPolicy(
      quote.feeInCents,
      subtotalInCents,
      restaurant.deliveryOffsetMode,
      restaurant.deliveryOffsetAmountInCents,
    );

    return {
      available: true,
      courierCostInCents: quote.feeInCents,
      customerDeliveryLineInCents,
      etaMinutes: quote.etaMinutes,
      distanceKm: 0,
    };
  }

  private unavailable(reason: NonNullable<DeliveryQuoteResult['reason']>, distanceKm: number): DeliveryQuoteResult {
    return {
      available: false,
      courierCostInCents: 0,
      customerDeliveryLineInCents: 0,
      etaMinutes: 0,
      distanceKm,
      reason,
    };
  }

  private buildAddress(r: Restaurant): string {
    return [r.address, r.address2, r.city, r.province, r.postalCode, r.country].filter(Boolean).join(', ');
  }

  /**
   * Create a new order with relational items. Dispatch is triggered separately
   * by `dispatchOrder` after payment confirmation.
   *
   * Upserts a `Customer` row keyed by email first (the durable identifier),
   * falling back to phone for legacy guests who only ever provided a phone
   * number. For a signed-in shopper, `accountId` is set; if a guest row
   * already exists for that email/phone, it's adopted onto the shopper.
   */
  async createOrder(dto: CreateOrderDto, opts?: { accountId?: string }): Promise<Order> {
    return this.prisma.$transaction(async (tx) => {
      const restaurant = await tx.restaurant.findUniqueOrThrow({
        where: { id: dto.restaurantId },
        select: { organizationId: true, province: true, collectsTax: true },
      });

      const [firstName, ...rest] = dto.customerName.trim().split(/\s+/);
      const lastName = rest.join(' ') || null;

      let existing = await tx.customer.findUnique({
        where: {
          organizationId_email: {
            organizationId: restaurant.organizationId,
            email: dto.customerEmail,
          },
        },
      });
      if (!existing && dto.customerPhone) {
        existing = await tx.customer.findUnique({
          where: {
            organizationId_phone: {
              organizationId: restaurant.organizationId,
              phone: dto.customerPhone,
            },
          },
        });
      }

      // Checkout marketing checkbox only takes effect on True. Unchecked is
      // not a revocation — that goes through the unsubscribe link / webhook.
      const consentUpdate =
        dto.marketingOptIn === true
          ? { marketingOptIn: true, marketingOptInAt: new Date(), marketingOptInSource: 'checkout' }
          : null;

      let customer;
      if (existing) {
        const updates: {
          accountId?: string;
          email?: string;
          phone?: string;
          marketingOptIn?: boolean;
          marketingOptInAt?: Date;
          marketingOptInSource?: string;
        } = {};
        if (opts?.accountId && !existing.accountId) updates.accountId = opts.accountId;
        if (!existing.email && dto.customerEmail) updates.email = dto.customerEmail;
        if (dto.customerPhone && existing.phone !== dto.customerPhone) updates.phone = dto.customerPhone;
        // Only stamp opt-in if not already opted in — preserves the original
        // consent timestamp/source for audit.
        if (consentUpdate && !existing.marketingOptIn) Object.assign(updates, consentUpdate);
        customer = Object.keys(updates).length
          ? await tx.customer.update({ where: { id: existing.id }, data: updates })
          : existing;
      } else {
        customer = await tx.customer.create({
          data: {
            organizationId: restaurant.organizationId,
            email: dto.customerEmail,
            phone: dto.customerPhone ?? null,
            firstName,
            lastName,
            accountId: opts?.accountId ?? null,
            ...(consentUpdate ?? {}),
          },
        });
      }

      const lastOrder = await tx.order.findFirst({
        where: { restaurantId: dto.restaurantId },
        orderBy: { orderNumber: 'desc' },
        select: { orderNumber: true },
      });
      const orderNumber = (lastOrder?.orderNumber ?? 0) + 1;
      const taxInCents = computeTaxInCents(dto.subtotalInCents, taxRateForRestaurant(restaurant));

      let couponId: string | null = null;
      let discountInCents = dto.discountInCents ?? 0;
      if (dto.couponCode) {
        const quote = await this.couponRedemption.quote(
          {
            organizationId: restaurant.organizationId,
            code: dto.couponCode,
            items: dto.items,
            subtotalInCents: dto.subtotalInCents,
            customerId: customer.id,
          },
          tx,
        );
        couponId = quote.coupon.id;
        discountInCents = quote.discountInCents;
      }

      const totalInCents = Math.max(
        0,
        dto.subtotalInCents + taxInCents + (dto.deliveryFeeInCents ?? 0) + (dto.tipInCents ?? 0) - discountInCents,
      );

      const order = await tx.order.create({
        data: {
          orderNumber,
          restaurantId: dto.restaurantId,
          type: dto.type ?? OrderType.DELIVERY,
          customerId: customer.id,
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          customerEmail: dto.customerEmail,
          deliveryAddress: dto.deliveryAddress,
          deliveryLat: dto.deliveryLat,
          deliveryLng: dto.deliveryLng,
          deliveryNotes: dto.deliveryNotes,
          deliveryFeeCharged: dto.deliveryFeeCharged ?? true,
          deliveryZoneOverride: dto.deliveryZoneOverride ?? false,
          subtotalInCents: dto.subtotalInCents,
          taxInCents,
          deliveryFeeInCents: dto.deliveryFeeInCents ?? 0,
          courierCostInCents: dto.courierCostInCents ?? 0,
          tipInCents: dto.tipInCents ?? 0,
          discountInCents,
          totalInCents,
          notes: dto.notes,
          scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null,
          paymentMethod: dto.paymentMethod,
          items: {
            create: dto.items.map((item) => {
              const modifierTotal = (item.modifiers ?? []).reduce(
                (sum, m) => sum + m.priceInCents * (m.quantity ?? 1),
                0,
              );
              return {
                menuItemId: item.menuItemId,
                name: item.name,
                quantity: item.quantity,
                unitPriceInCents: item.unitPriceInCents,
                totalInCents: item.quantity * item.unitPriceInCents + modifierTotal,
                notes: item.notes,
                modifiers: {
                  create: (item.modifiers ?? []).map((mod) => ({
                    modifierId: mod.modifierId,
                    name: mod.name,
                    priceInCents: mod.priceInCents,
                    quantity: mod.quantity ?? 1,
                  })),
                },
              };
            }),
          },
        },
        include: {
          items: { include: { modifiers: true } },
        },
      });

      if (couponId) {
        await this.couponRedemption.recordUsage(tx, {
          couponId,
          orderId: order.id,
          customerId: customer.id,
          amountInCents: discountInCents,
        });
      }

      return order;
    });
  }

  /**
   * Queue dispatch for an order (called after payment confirmation). This is the
   * single funnel for "order is real and going to happen" — it runs for
   * IN_STORE checkout, ONLINE post-payment, and direct create paths — so the
   * order-confirmed customer email lives here too. PICKUP and DINE_IN orders
   * skip the courier queue but still get the email.
   */
  async dispatchOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return;
    if (order.type === OrderType.DELIVERY) {
      await this.dispatchQueue.add(
        'create-delivery',
        { orderId },
        { attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
      );
    }
    await this.email.sendOrderConfirmed(orderId);
    await this.realtime.emitOrderNew(orderId);
  }

  /**
   * Mark a PICKUP order as ready for pickup. Called from the dashboard "Mark
   * Ready" button. Idempotent: a second call after the first is a no-op (so
   * the customer doesn't get two ready emails if the staff double-taps).
   */
  async markOrderReady(orderId: string, organizationId: string): Promise<Order> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.restaurant.organizationId !== organizationId) {
      throw new NotFoundException('Order not found');
    }
    if (order.type !== OrderType.PICKUP) {
      throw new BadRequestException('Only pickup orders can be marked ready');
    }
    if (order.status === OrderStatus.READY) return order;

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { status: OrderStatus.READY, readyAt: new Date() },
    });
    await this.creditLoyaltyOnPickupReady(orderId);
    await this.email.sendOrderReady(orderId);
    return updated;
  }

  /**
   * Pickup orders never reach DELIVERED — fulfillment for pickup = the kitchen
   * marking the order ready. Credit loyalty here so signed-in customers earn
   * points on pickup orders, mirroring the delivered-order webhook flow in
   * DoorDash/UberDirect services. Guests (no accountId) skip.
   */
  private async creditLoyaltyOnPickupReady(orderId: string): Promise<void> {
    const fresh = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        subtotalInCents: true,
        restaurant: { select: { organizationId: true } },
        customer: { select: { id: true, accountId: true } },
      },
    });
    if (!fresh?.customer?.accountId) return;

    await this.prisma.customer.update({
      where: { id: fresh.customer.id },
      data: {
        totalOrders: { increment: 1 },
        totalSpentInCents: { increment: fresh.subtotalInCents },
      },
    });

    await this.loyalty.creditOrderEarn({
      organizationId: fresh.restaurant.organizationId,
      customerId: fresh.customer.id,
      orderId,
      subtotalInCents: fresh.subtotalInCents,
    });
  }

  /**
   * Create a courier delivery for a paid order via the active provider
   * (DoorDash or Uber Direct, selected by COURIER_PROVIDER). Called from the
   * dispatch BullMQ worker. On 5xx errors throws to trigger BullMQ retry; on
   * 4xx errors marks the order CANCELLED (caller should refund).
   */
  async createCourierDelivery(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true, items: true },
    });
    if (!order) {
      this.logger.warn(`createCourierDelivery: order ${orderId} not found`);
      return;
    }
    if (order.type !== OrderType.DELIVERY) return;
    if (order.courierExternalId) {
      return;
    }
    if (!order.deliveryAddress) {
      this.logger.error(`Order ${orderId} has no deliveryAddress; cannot dispatch`);
      return;
    }
    if (!order.customerPhone) {
      this.logger.error(`Order ${orderId} has no customerPhone; cannot dispatch delivery`);
      return;
    }

    try {
      const result = await this.courier().createDelivery({
        externalDeliveryId: order.id,
        pickupAddress: this.buildAddress(order.restaurant),
        pickupBusinessName: order.restaurant.name,
        pickupPhoneNumber: order.restaurant.phone,
        dropoffAddress: order.deliveryAddress,
        dropoffPhoneNumber: order.customerPhone,
        dropoffInstructions: order.deliveryNotes ?? undefined,
        dropoffContactGivenName: order.customerName.split(' ')[0],
        dropoffContactFamilyName: order.customerName.split(' ').slice(1).join(' ') || undefined,
        orderValueInCents: order.subtotalInCents,
        tipInCents: order.tipInCents,
      });

      await this.prisma.order.update({
        where: { id: order.id },
        data: {
          courierExternalId: result.externalDeliveryId,
          courierTrackingUrl: result.trackingUrl,
          courierCostInCents: result.feeInCents > 0 ? result.feeInCents : order.courierCostInCents,
          status: OrderStatus.CONFIRMED,
          confirmedAt: new Date(),
        },
      });
      this.logger.log(`Order ${order.id} dispatched to ${this.courierProvider} (${result.externalDeliveryId})`);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status && status >= 400 && status < 500) {
        await this.prisma.order.update({
          where: { id: order.id },
          data: {
            status: OrderStatus.CANCELLED,
            cancelledAt: new Date(),
            cancellationReason: `Courier unavailable: ${(err as Error).message}`,
          },
        });
        this.logger.error(
          `Order ${order.id} cancelled — ${this.courierProvider} rejected delivery: ${(err as Error).message}`,
        );
        await this.email.sendOrderCancelled(order.id);
        await this.realtime.emitOrderCancelledById(order.id);
        return;
      }
      throw err;
    }
  }

  /** Get orders for a restaurant */
  async getOrdersByRestaurant(restaurantId: string, status?: OrderStatus): Promise<Order[]> {
    return this.prisma.order.findMany({
      where: {
        restaurantId,
        ...(status && { status }),
      },
      include: {
        items: { include: { modifiers: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}

/**
 * Apply the restaurant's delivery-offset policy to DoorDash's quote
 * to compute what the customer pays at checkout.
 */
function applyOffsetPolicy(
  courierCostInCents: number,
  subtotalInCents: number,
  mode: DeliveryOffsetMode,
  amountInCents: number | null,
): number {
  switch (mode) {
    case DeliveryOffsetMode.ABSORB_ALL:
      return 0;
    case DeliveryOffsetMode.FIXED_OFFSET:
      return Math.max(0, courierCostInCents - (amountInCents ?? 0));
    case DeliveryOffsetMode.FREE_OVER_THRESHOLD:
      return amountInCents != null && subtotalInCents >= amountInCents ? 0 : courierCostInCents;
    case DeliveryOffsetMode.PASSTHROUGH:
    default:
      return courierCostInCents;
  }
}
