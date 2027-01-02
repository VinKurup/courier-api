import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  Order,
  OrderStatus,
  OrderType,
  PaymentMethod,
  PaymentStatus,
  DeliveryOffsetMode,
  Restaurant,
} from 'src/generated/prisma/client';
import { CreateOrderDto } from './dto/create-order.dto';
import { lineUnitPriceInCents, priceOrderItems } from './price-order-items';
import { DISPATCH_QUEUE } from 'src/queues/queues.module';
import { DoorDashService } from 'src/doordash/doordash.service';
import { UberDirectService } from 'src/uber-direct/uber-direct.service';
import { EmailService } from 'src/notifications/email.service';
import { ShopperService } from 'src/shopper/shopper.service';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { CouponRedemptionService } from 'src/coupons/coupon-redemption.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { OrderEventsService } from 'src/order-events/order-events.service';
import { PaymentsService, type ItemChange } from 'src/payments/payments.service';
import { todayStartInTimezone } from 'src/tax/canadian-tax';
import { computeOrderTaxes, type DishTax, taxesForDish } from 'src/tax/order-tax';
import { Prisma } from 'src/generated/prisma/client';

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
type CourierService = Pick<DoorDashService, 'getQuote' | 'createDelivery' | 'cancelDelivery'>;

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

/** How long a restaurant has to accept an order on its POS before we cancel it. */
const POS_ACCEPT_WINDOW_MS = 10 * 60_000;

/** The POS isn't told about status changes made here, only about a cancel. */
function assertNotOnPos(order: { acceptBy: Date | null }): void {
  if (order.acceptBy) {
    throw new BadRequestException("This order is on the restaurant's POS. Change its status there.");
  }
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
    private events: OrderEventsService,
    private shopper: ShopperService,
    @Inject(forwardRef(() => PaymentsService))
    private payments: PaymentsService,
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
   * The shopper's Clerk-verified email, or null if they already have a customer
   * row here. If Clerk is down it's also null, and the order goes in as a guest's.
   */
  private async verifiedEmailForNewLink(accountId: string, restaurantId: string): Promise<string | null> {
    const linked = await this.prisma.customer.findFirst({
      where: { accountId, organization: { restaurants: { some: { id: restaurantId } } } },
      select: { id: true },
    });
    if (linked) return null;
    try {
      return await this.shopper.getVerifiedEmail(accountId);
    } catch (err) {
      this.logger.warn(`No verified email for shopper ${accountId}, order placed as guest: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Create a new order with relational items. Dispatch is triggered separately
   * by `dispatchOrder` after payment confirmation.
   *
   * Whose `Customer` row the order goes on: a typed email or phone never proves
   * who someone is, so only the session decides it.
   *  - Signed in: the row with their accountId, else an unclaimed row with their
   *    Clerk-verified email (which is then linked), else a new row.
   *  - Guest: the row with the typed email, else phone. The order is attached,
   *    but it can't spend points, use member promos or link an account.
   */
  async createOrder(dto: CreateOrderDto, opts?: { accountId?: string }): Promise<Order> {
    // Idempotency: a retried/double-submitted checkout carries the same
    // clientRequestId. Return the original order instead of creating a second.
    if (dto.clientRequestId) {
      // Include the same relations as the normal create return, so a deduped
      // retry is shape-identical to a fresh order for every consumer.
      const existingOrder = await this.prisma.order.findUnique({
        where: { clientRequestId: dto.clientRequestId },
        include: { items: { include: { modifiers: true } } },
      });
      if (existingOrder) return existingOrder;
    }
    const accountId = opts?.accountId;
    // Before the transaction, so a slow Clerk doesn't hold it open.
    const verifiedEmail = accountId ? await this.verifiedEmailForNewLink(accountId, dto.restaurantId) : null;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const restaurant = await tx.restaurant.findUniqueOrThrow({
          where: { id: dto.restaurantId },
          select: { id: true, organizationId: true, province: true, collectsTax: true, posEnabled: true },
        });

        const items = await priceOrderItems(tx, restaurant, dto.items);
        const subtotalInCents = items.reduce((sum, item) => sum + item.totalInCents, 0);
        // The cart was built from an outdated menu. Never charge a price the customer didn't see.
        if (subtotalInCents !== dto.subtotalInCents) {
          throw new ConflictException('Menu prices have changed. Please refresh the page and try again.');
        }

        const [firstName, ...rest] = dto.customerName.trim().split(/\s+/);
        const lastName = rest.join(' ') || null;

        // Checkout marketing checkbox only takes effect on True. Unchecked is
        // not a revocation — that goes through the unsubscribe link / webhook.
        const consentUpdate =
          dto.marketingOptIn === true
            ? { marketingOptIn: true, marketingOptInAt: new Date(), marketingOptInSource: 'checkout' }
            : null;

        const { organizationId } = restaurant;
        const findByEmail = (email: string) =>
          tx.customer.findUnique({ where: { organizationId_email: { organizationId, email } } });
        const phoneOwner = dto.customerPhone
          ? await tx.customer.findUnique({
              where: { organizationId_phone: { organizationId, phone: dto.customerPhone } },
            })
          : null;

        const own = accountId
          ? await tx.customer.findFirst({ where: { organizationId, accountId }, orderBy: { createdAt: 'asc' } })
          : null;
        const verifiedOwner = !own && verifiedEmail ? await findByEmail(verifiedEmail) : null;
        const isShopper = !!own || !!verifiedEmail;
        const existing = isShopper
          ? (own ?? (verifiedOwner?.accountId ? null : verifiedOwner))
          : ((await findByEmail(dto.customerEmail)) ?? phoneOwner);

        let customer;
        if (existing) {
          const updates: Prisma.CustomerUncheckedUpdateInput = {};
          if (isShopper && !existing.accountId) updates.accountId = accountId;
          // A guest can't change a member's phone. A phone that belongs to another
          // customer stays there: it's unique, so taking it would fail the checkout.
          if (dto.customerPhone && !phoneOwner && (isShopper || !existing.accountId)) {
            updates.phone = dto.customerPhone;
          }
          // Only stamp opt-in if not already opted in — preserves the original
          // consent timestamp/source for audit.
          if (consentUpdate && !existing.marketingOptIn) Object.assign(updates, consentUpdate);
          customer = Object.keys(updates).length
            ? await tx.customer.update({ where: { id: existing.id }, data: updates })
            : existing;
        } else {
          customer = await tx.customer.create({
            data: {
              organizationId,
              // Another account can already have the shopper's email. The order keeps the typed one.
              email: isShopper ? (verifiedOwner ? null : verifiedEmail) : dto.customerEmail,
              phone: phoneOwner ? null : (dto.customerPhone ?? null),
              firstName,
              lastName,
              accountId: isShopper ? accountId : null,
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

        let couponId: string | null = null;
        let lineDiscountsInCents: number[] = [];
        let discountInCents = 0;
        if (dto.couponCode) {
          const quote = await this.couponRedemption.quote(
            {
              organizationId: restaurant.organizationId,
              code: dto.couponCode,
              items,
              subtotalInCents,
              customerId: customer.id,
              accountId,
            },
            tx,
          );
          couponId = quote.coupon.id;
          discountInCents = quote.discountInCents;
          lineDiscountsInCents = quote.lineDiscountsInCents;
        }
        // Discounts come off before tax.
        const lines = items.map((item, i) => ({ ...item, discountInCents: lineDiscountsInCents[i] ?? 0 }));
        const orderDiscountInCents = discountInCents - lines.reduce((sum, l) => sum + l.discountInCents, 0);
        const taxInCents = computeOrderTaxes(lines, orderDiscountInCents).reduce((sum, t) => sum + t.amount, 0);

        let loyaltyRewardId: string | null = null;
        let loyaltyPointsSpent = 0;
        let rewardLine: {
          menuItemId: string;
          name: string;
          quantity: number;
          unitPriceInCents: number;
          totalInCents: number;
          taxes: DishTax[];
          modifiers: { create: [] };
        } | null = null;
        if (dto.loyaltyRewardId) {
          const quote = await this.loyalty.quoteRedemption(
            {
              organizationId: restaurant.organizationId,
              customerId: customer.id,
              accountId,
              rewardId: dto.loyaltyRewardId,
              subtotalInCents,
            },
            tx,
          );
          loyaltyRewardId = quote.rewardId;
          loyaltyPointsSpent = quote.pointCost;
          rewardLine = {
            menuItemId: quote.menuItemId,
            name: quote.menuItemName,
            quantity: 1,
            unitPriceInCents: 0,
            totalInCents: 0,
            taxes: taxesForDish(restaurant, quote.menuItem),
            modifiers: { create: [] },
          };
        }

        const totalInCents = Math.max(
          0,
          subtotalInCents + taxInCents + (dto.deliveryFeeInCents ?? 0) + (dto.tipInCents ?? 0) - discountInCents,
        );

        const forPos = restaurant.posEnabled && dto.paymentMethod === PaymentMethod.IN_STORE;

        const order = await tx.order.create({
          data: {
            // Saved with the order, so a crash can't leave it out of the POS's queue.
            ...(forPos && { acceptBy: new Date(Date.now() + POS_ACCEPT_WINDOW_MS), posPendingVersion: 1 }),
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
            subtotalInCents,
            taxInCents,
            deliveryFeeInCents: dto.deliveryFeeInCents ?? 0,
            courierCostInCents: dto.courierCostInCents ?? 0,
            tipInCents: dto.tipInCents ?? 0,
            discountInCents,
            totalInCents,
            loyaltyRewardId,
            loyaltyPointsSpent,
            clientRequestId: dto.clientRequestId ?? null,
            notes: dto.notes,
            scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null,
            paymentMethod: dto.paymentMethod,
            items: {
              create: [
                ...lines.map((line) => ({ ...line, modifiers: { create: line.modifiers } })),
                ...(rewardLine ? [rewardLine] : []),
              ],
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
        // The POS sees the order as soon as this commits, so the points must come off with it.
        if (forPos && loyaltyRewardId) {
          await this.loyalty.applyRedemptionInTx(tx, {
            customerId: customer.id,
            rewardId: loyaltyRewardId,
            orderId: order.id,
            pointCost: loyaltyPointsSpent,
          });
        }

        return order;
      });
    } catch (err) {
      // Race backstop: a concurrent duplicate lost the unique-index insert.
      // Re-fetch the winner by clientRequestId and return it.
      if (dto.clientRequestId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.order.findUnique({
          where: { clientRequestId: dto.clientRequestId },
          include: { items: { include: { modifiers: true } } },
        });
        if (winner) return winner;
      }
      throw err;
    }
  }

  /**
   * Queue dispatch for an order (called after payment confirmation). This is the
   * single funnel for "order is real and going to happen" — it runs for
   * IN_STORE checkout, ONLINE post-payment, and direct create paths — so the
   * order-confirmed customer email lives here too. PICKUP and DINE_IN orders
   * skip the courier queue but still get the email.
   */
  async dispatchOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
    });
    if (!order) return;
    // createOrder already queued it for the POS. The customer is emailed when
    // the restaurant accepts, not now.
    if (order.acceptBy) {
      if (order.status === OrderStatus.PENDING) await this.realtime.emitOrderNew(orderId);
      return;
    }
    if (order.type === OrderType.DELIVERY) {
      await this.dispatchQueue.add(
        'create-delivery',
        { orderId },
        // One job per order: a retried payment webhook calls this again.
        { jobId: `create-delivery-${orderId}`, attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
      );
    }
    await this.email.sendOrderConfirmed(orderId);
    await this.realtime.emitOrderNew(orderId);
  }

  /**
   * Cancel every POS order whose accept window has ended without an answer.
   * Runs every minute from the database, so no order depends on its own timer.
   */
  async cancelExpiredPosOrders(): Promise<void> {
    const expired = await this.prisma.order.findMany({
      where: { status: OrderStatus.PENDING, acceptBy: { lte: new Date() } },
      select: { id: true },
    });
    for (const { id } of expired) {
      try {
        await this.cancelUnacceptedOrder(id);
      } catch (err) {
        // Still PENDING, so the next run tries again. Don't hold up the others.
        this.logger.error(`Could not cancel expired order ${id}: ${(err as Error).message}`);
      }
    }
  }

  /** Does nothing if the restaurant has answered. */
  private async cancelUnacceptedOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (order?.status !== OrderStatus.PENDING) return;
    try {
      await this.cancelOrder(orderId, order.restaurant.organizationId, {
        reason: 'The restaurant did not answer in time',
        refundMode: 'none',
        onlyIfStatus: OrderStatus.PENDING,
      });
    } catch (err) {
      // P2025: the restaurant accepted it in the same moment, so there's nothing to cancel.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return;
      throw err;
    }
  }

  /**
   * Mark a PICKUP order as ready for pickup. Called from the dashboard "Mark
   * Ready" button. Idempotent: a second call after the first is a no-op (so
   * the customer doesn't get two ready emails if the staff double-taps).
   */
  async markOrderReady(orderId: string, organizationId: string, operatorId?: string): Promise<Order> {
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
    assertNotOnPos(order);
    if (order.status === OrderStatus.READY) return order;
    if (order.status === OrderStatus.PICKED_UP) return order;
    if (order.status === OrderStatus.CANCELLED) throw new BadRequestException('This order was cancelled');

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { status: OrderStatus.READY, readyAt: new Date() },
    });
    await this.events.record({
      orderId,
      type: 'MARKED_READY',
      actorId: operatorId,
      payload: { previousStatus: order.status },
    });
    // Already set when a POS marked the order ready and then undid it.
    if (!order.readyAt) await this.creditLoyaltyOnPickupReady(orderId);
    await this.email.sendOrderReady(orderId);
    await this.realtime.emitOrderStatusById(orderId, OrderStatus.READY);
    return updated;
  }

  /**
   * Mark a PICKUP order as picked up by the customer — the true terminal for
   * pickup. Must follow READY. Idempotent on re-entry. Sends the "thanks,
   * leave a review" email (the customer now has the food); loyalty was
   * already credited on READY.
   */
  async markOrderPickedUp(orderId: string, organizationId: string, operatorId?: string): Promise<Order> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.restaurant.organizationId !== organizationId) {
      throw new NotFoundException('Order not found');
    }
    if (order.type !== OrderType.PICKUP) {
      throw new BadRequestException('Only pickup orders can be marked picked up from this endpoint');
    }
    assertNotOnPos(order);
    if (order.status === OrderStatus.PICKED_UP) return order;
    if (order.status !== OrderStatus.READY) {
      throw new BadRequestException('Order must be marked ready before it can be marked picked up');
    }

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { status: OrderStatus.PICKED_UP, pickedUpAt: new Date() },
    });
    await this.events.record({
      orderId,
      type: 'MARKED_PICKED_UP',
      actorId: operatorId,
    });
    await this.realtime.emitOrderStatusById(orderId, OrderStatus.PICKED_UP);
    // The order is now in the customer's hands → invite a review. Fires once:
    // the early-return above (status === PICKED_UP) prevents a re-mark resend.
    await this.email.sendOrderPickedUp(orderId);
    return updated;
  }

  /**
   * Operator-initiated cancel. Composes courier cancel (if dispatched),
   * optional refund (delegates to PaymentsService.refundOrder), status flip
   * to CANCELLED, audit event, customer email, and realtime broadcast.
   *
   * Order of operations matters. The courier call goes first so we don't
   * issue a refund only to discover the driver already grabbed the food —
   * if the courier rejects the cancel, we abort with 409 and refund nothing.
   * The status flip happens last because refundOrder() sets status=REFUNDED
   * on a full refund; we want CANCELLED to win (it reflects operator intent).
   * The webhook handler is patched to preserve CANCELLED for the same reason.
   *
   * refundMode:
   *   - 'full'    refund the remaining balance
   *   - 'partial' refund opts.refundAmountInCents (required if partial)
   *   - 'none'    don't touch Stripe (use for IN_STORE or comped orders)
   * If the order isn't refundable (IN_STORE / not captured), refund is
   * silently skipped — the cancel still proceeds.
   */
  async cancelOrder(
    orderId: string,
    organizationId: string,
    opts: {
      reason: string;
      refundMode: 'full' | 'partial' | 'none';
      refundAmountInCents?: number;
      operatorId?: string;
      /** The POS cancelled it, so the cancellation isn't sent back to the POS. */
      cancelledByPos?: boolean;
      /** Fail with P2025 instead of cancelling if the status has changed. */
      onlyIfStatus?: OrderStatus;
    },
  ): Promise<Order> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.restaurant.organizationId !== organizationId) {
      throw new NotFoundException('Order not found');
    }
    if (order.status === OrderStatus.CANCELLED) return order;
    const nonCancellable: OrderStatus[] = [
      OrderStatus.PICKED_UP,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
      OrderStatus.REFUNDED,
    ];
    if (nonCancellable.includes(order.status)) {
      throw new BadRequestException(`Order is past the point of cancel (${order.status}). Use refund instead.`);
    }
    if (opts.refundMode === 'partial' && (!opts.refundAmountInCents || opts.refundAmountInCents <= 0)) {
      throw new BadRequestException('refundAmountInCents is required when refundMode is partial');
    }

    if (order.courierExternalId) {
      try {
        await this.courier().cancelDelivery(order.courierExternalId);
      } catch (err) {
        const msg = (err as Error).message;
        this.logger.warn(`Cancel rejected by ${this.courierProvider} for order ${orderId}: ${msg}`);
        throw new ConflictException(
          `Courier rejected the cancel: ${msg}. Driver may already be en route — cancel through ${this.courierProvider} directly.`,
        );
      }
    }

    if (opts.refundMode !== 'none') {
      const refundable =
        order.paymentMethod === PaymentMethod.ONLINE &&
        order.stripePaymentIntentId &&
        (order.paymentStatus === PaymentStatus.CAPTURED || order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED) &&
        order.refundedInCents < order.totalInCents;
      if (refundable) {
        await this.payments.refundOrder(orderId, organizationId, {
          amountInCents: opts.refundMode === 'full' ? undefined : opts.refundAmountInCents,
          reason: opts.reason,
          operatorId: opts.operatorId,
        });
      } else {
        this.logger.log(
          `cancelOrder: skipping refund on ${orderId} — not Stripe-refundable (payment=${order.paymentMethod}/${order.paymentStatus})`,
        );
      }
    }

    const updated = await this.prisma.order.update({
      where: { id: orderId, status: opts.onlyIfStatus },
      data: {
        status: OrderStatus.CANCELLED,
        cancelledAt: new Date(),
        cancellationReason: opts.reason,
        cancelledBy: opts.operatorId ?? null,
        ...(order.acceptBy && { posPendingVersion: opts.cancelledByPos ? null : 2 }),
      },
    });

    // The customer paid between our read and this write, so no refund was considered above.
    // The payment webhook may send this refund too. Stripe treats the two as one only if they
    // are identical, so operatorId is left out.
    if (order.paymentStatus !== updated.paymentStatus && updated.paymentStatus === PaymentStatus.CAPTURED) {
      await this.payments
        .refundOrder(orderId, organizationId, { reason: opts.reason })
        .catch((err: Error) =>
          this.logger.error(`Order ${orderId} was cancelled while being paid; refund it by hand: ${err.message}`),
        );
    }

    // Always return loyalty on a terminal cancel, independent of the refund
    // decision — points are a separate ledger from the money. Both are
    // idempotent: when a refund was also issued, these are no-ops (the refund
    // path already reversed).
    await this.loyalty.reverseOrderEarn(orderId);
    await this.loyalty.reverseRedemption(orderId);
    await this.couponRedemption.releaseUsage(orderId);

    await this.events.record({
      orderId,
      type: 'CANCELLED',
      actorId: opts.operatorId,
      payload: {
        reason: opts.reason,
        refundMode: opts.refundMode,
        refundAmountInCents: opts.refundAmountInCents ?? null,
        previousStatus: order.status,
        courierCancelled: !!order.courierExternalId,
      },
    });
    await this.email.sendOrderCancelled(orderId);
    await this.realtime.emitOrderCancelledById(orderId);

    this.logger.log(
      `Order ${orderId} cancelled by operator ${opts.operatorId ?? 'unknown'} (was ${order.status}, refundMode=${opts.refundMode})`,
    );
    return updated;
  }

  /**
   * Remove a line item from an order. Refunds the item's full line value
   * (subtotal + proportional tax) when the order is Stripe-refundable; for
   * IN_STORE / uncaptured orders the item is removed and the operator
   * handles the cash adjustment.
   *
   * Only allowed before the kitchen has plated (status in
   * PENDING/CONFIRMED/PREPARING). Past READY, food is ready — refund without
   * editing the line, or cancel the whole order.
   */
  async removeOrderItem(
    orderId: string,
    itemId: string,
    organizationId: string,
    opts: { reason: string; operatorId?: string },
  ): Promise<Order> {
    const { order, item } = await this.loadEditableItem(orderId, itemId, organizationId);

    // Refund first: if it fails, or we stop in between, the item is still there to try again.
    const refundedInCents = await this.issueItemEditRefund(
      orderId,
      organizationId,
      item.totalInCents,
      { itemId, fromQuantity: item.quantity, toQuantity: 0 },
      opts.reason,
      opts.operatorId,
    );

    await this.prisma.orderItem.delete({ where: { id: itemId } });

    await this.events.record({
      orderId,
      type: 'ITEM_REMOVED',
      actorId: opts.operatorId,
      payload: {
        itemId,
        name: item.name,
        quantity: item.quantity,
        itemTotalInCents: item.totalInCents,
        refundedInCents,
        reason: opts.reason,
        orderStatus: order.status,
      },
    });

    this.logger.log(
      `Item ${itemId} (${item.name}) removed from order ${orderId} by ${opts.operatorId ?? 'unknown'}; refunded ${refundedInCents}¢`,
    );

    return this.fetchOrderWithItems(orderId);
  }

  /**
   * Edit a line item's quantity or notes. Quantity may only be reduced —
   * adding to an order means a new charge against the customer, which the
   * captured PaymentIntent can't accommodate; that path is deferred to a
   * future add-to-order flow.
   *
   * The refund for a quantity reduction is `(oldQty - newQty) ×` the unit
   * price including modifiers, plus proportional tax.
   */
  async updateOrderItem(
    orderId: string,
    itemId: string,
    organizationId: string,
    opts: { quantity?: number; notes?: string | null; reason: string; operatorId?: string },
  ): Promise<Order> {
    if (opts.quantity == null && opts.notes === undefined) {
      throw new BadRequestException('Provide quantity or notes to update');
    }

    const { order, item } = await this.loadEditableItem(orderId, itemId, organizationId);

    const dataUpdate: { quantity?: number; totalInCents?: number; notes?: string | null } = {};
    let subtotalRefundInCents = 0;

    if (opts.quantity != null) {
      if (!Number.isInteger(opts.quantity) || opts.quantity <= 0) {
        throw new BadRequestException('Quantity must be a positive integer (use remove to set to zero)');
      }
      if (opts.quantity > item.quantity) {
        throw new BadRequestException('Quantity can only be reduced. Ring up additions as a separate order.');
      }
      if (opts.quantity < item.quantity) {
        const reducedBy = item.quantity - opts.quantity;
        const unitPriceInCents = lineUnitPriceInCents(item);
        subtotalRefundInCents = reducedBy * unitPriceInCents;
        dataUpdate.quantity = opts.quantity;
        dataUpdate.totalInCents = opts.quantity * unitPriceInCents;
      }
    }

    if (opts.notes !== undefined) {
      dataUpdate.notes = opts.notes;
    }

    if (Object.keys(dataUpdate).length === 0) {
      // Quantity unchanged and notes unchanged — nothing to do.
      return this.fetchOrderWithItems(orderId);
    }

    // Refund first, as in removeOrderItem.
    const refundedInCents = await this.issueItemEditRefund(
      orderId,
      organizationId,
      subtotalRefundInCents,
      { itemId, fromQuantity: item.quantity, toQuantity: opts.quantity ?? item.quantity },
      opts.reason,
      opts.operatorId,
    );

    await this.prisma.orderItem.update({ where: { id: itemId }, data: dataUpdate });

    await this.events.record({
      orderId,
      type: 'ITEM_UPDATED',
      actorId: opts.operatorId,
      payload: {
        itemId,
        name: item.name,
        before: { quantity: item.quantity, notes: item.notes, totalInCents: item.totalInCents },
        after: dataUpdate,
        refundedInCents,
        reason: opts.reason,
        orderStatus: order.status,
      },
    });

    this.logger.log(
      `Item ${itemId} on order ${orderId} updated by ${opts.operatorId ?? 'unknown'} (refunded ${refundedInCents}¢)`,
    );

    return this.fetchOrderWithItems(orderId);
  }

  /** Shared validation + load for the item-edit endpoints. */
  private async loadEditableItem(orderId: string, itemId: string, organizationId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (!order || order.restaurant.organizationId !== organizationId) {
      throw new NotFoundException('Order not found');
    }
    if (order.acceptBy) {
      throw new BadRequestException("This order is on the restaurant's POS and can't be edited. Cancel it instead.");
    }
    const editable: OrderStatus[] = [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PREPARING];
    if (!editable.includes(order.status)) {
      throw new BadRequestException(
        `Order can't be edited at status ${order.status}. Items can only change before the kitchen marks ready.`,
      );
    }
    const item = await this.prisma.orderItem.findUnique({ where: { id: itemId }, include: { modifiers: true } });
    if (!item || item.orderId !== orderId) {
      throw new NotFoundException('Order item not found');
    }
    return { order, item };
  }

  /**
   * Issue a refund for an item-edit's subtotal delta, including proportional
   * tax. No-ops (returns 0) for IN_STORE or pre-capture orders — the item
   * change still happens; payment adjustment is operator-handled.
   */
  private async issueItemEditRefund(
    orderId: string,
    organizationId: string,
    subtotalRefundInCents: number,
    itemChange: ItemChange,
    reason: string,
    operatorId?: string,
  ): Promise<number> {
    if (subtotalRefundInCents <= 0) return 0;
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return 0;
    const refundable =
      order.paymentMethod === PaymentMethod.ONLINE &&
      order.stripePaymentIntentId &&
      (order.paymentStatus === PaymentStatus.CAPTURED || order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED) &&
      order.refundedInCents < order.totalInCents;
    if (!refundable) {
      this.logger.log(
        `issueItemEditRefund: skipping ${subtotalRefundInCents}¢ refund on ${orderId} — order not Stripe-refundable`,
      );
      return 0;
    }
    const taxRefund =
      order.subtotalInCents > 0 ? Math.round(subtotalRefundInCents * (order.taxInCents / order.subtotalInCents)) : 0;
    const target = subtotalRefundInCents + taxRefund;
    const maxRefundable = order.totalInCents - order.refundedInCents;
    const amount = Math.min(target, maxRefundable);
    if (amount <= 0) return 0;
    await this.payments.refundOrder(orderId, organizationId, {
      amountInCents: amount,
      itemChange,
      reason,
      operatorId,
    });
    return amount;
  }

  private fetchOrderWithItems(orderId: string): Promise<Order> {
    return this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { include: { modifiers: true } } },
    });
  }

  /**
   * Pickup orders never reach DELIVERED — fulfillment for pickup = the kitchen
   * marking the order ready. Credit loyalty here so signed-in customers earn
   * points on pickup orders, mirroring the delivered-order webhook flow in
   * DoorDash/UberDirect services. Guests (no accountId) skip.
   */
  async creditLoyaltyOnPickupReady(orderId: string): Promise<void> {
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
      await this.realtime.emitOrderStatusById(order.id, OrderStatus.CONFIRMED);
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
        await this.loyalty.reverseOrderEarn(order.id);
        await this.loyalty.reverseRedemption(order.id);
        await this.couponRedemption.releaseUsage(order.id);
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
        couponUsages: { include: { coupon: { select: { code: true, description: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * "Today" feed for the live operator queue:
   *   - every in-flight order (any date)
   *   - plus every terminal order from today (restaurant-local)
   *
   * Single-day volume is bounded, so no pagination. Sorting puts in-flight
   * first by status-priority then age, with today's finished orders below.
   */
  async getTodayOrders(restaurantId: string): Promise<Order[]> {
    const restaurant = await this.prisma.restaurant.findUniqueOrThrow({
      where: { id: restaurantId },
      select: { timezone: true },
    });
    const todayStart = todayStartInTimezone(restaurant.timezone);

    const orders = await this.prisma.order.findMany({
      where: {
        restaurantId,
        OR: [
          ...inFlightOrderWhere(),
          {
            createdAt: { gte: todayStart },
            OR: terminalOrderWhere(),
          },
        ],
      },
      include: {
        items: { include: { modifiers: true } },
        couponUsages: { include: { coupon: { select: { code: true, description: true } } } },
        loyaltyReward: { select: { menuItemId: true } },
      },
    });

    return sortTodayOrders(orders);
  }

  /**
   * Prior-day terminal orders, cursor-paginated. Cursor on `id` with
   * orderBy `[createdAt desc, id desc]` so ties on createdAt don't drop or
   * dupe rows across pages.
   */
  async getOrderHistory(
    restaurantId: string,
    opts: { cursor?: string; limit?: number; from?: Date; to?: Date } = {},
  ): Promise<{ items: Order[]; nextCursor: string | null }> {
    const restaurant = await this.prisma.restaurant.findUniqueOrThrow({
      where: { id: restaurantId },
      select: { timezone: true },
    });
    const todayStart = todayStartInTimezone(restaurant.timezone);
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);

    const createdAtFilter: Prisma.DateTimeFilter = {
      lt: opts.to && opts.to < todayStart ? opts.to : todayStart,
    };
    if (opts.from) createdAtFilter.gte = opts.from;

    const orders = await this.prisma.order.findMany({
      where: {
        restaurantId,
        createdAt: createdAtFilter,
        OR: terminalOrderWhere(),
      },
      include: {
        items: { include: { modifiers: true } },
        couponUsages: { include: { coupon: { select: { code: true, description: true } } } },
        loyaltyReward: { select: { menuItemId: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(opts.cursor && { cursor: { id: opts.cursor }, skip: 1 }),
    });

    const hasMore = orders.length > limit;
    const items = hasMore ? orders.slice(0, limit) : orders;
    const nextCursor = hasMore ? items[items.length - 1].id : null;
    return { items, nextCursor };
  }
}

// ─── Terminal / in-flight predicates (type-aware) ───────────────────────────
//
// Pickup and dine-in end at PICKED_UP (the operator-confirmed handoff).
// Delivery ends at DELIVERED — PICKED_UP for delivery means "driver in
// transit," which is still in-flight from the operator's POV.

const IN_FLIGHT_STATUSES_PICKUP: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
  OrderStatus.READY,
];
const IN_FLIGHT_STATUSES_DELIVERY: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
  OrderStatus.READY,
  OrderStatus.PICKED_UP,
];

function inFlightOrderWhere(): Prisma.OrderWhereInput[] {
  return [
    { type: OrderType.PICKUP, status: { in: IN_FLIGHT_STATUSES_PICKUP } },
    { type: OrderType.DINE_IN, status: { in: IN_FLIGHT_STATUSES_PICKUP } },
    { type: OrderType.DELIVERY, status: { in: IN_FLIGHT_STATUSES_DELIVERY } },
  ];
}

function terminalOrderWhere(): Prisma.OrderWhereInput[] {
  return [
    { status: { in: [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.REFUNDED] } },
    {
      type: { in: [OrderType.PICKUP, OrderType.DINE_IN] },
      status: OrderStatus.PICKED_UP,
    },
  ];
}

function isTerminalForType(type: OrderType, status: OrderStatus): boolean {
  if (status === OrderStatus.DELIVERED || status === OrderStatus.CANCELLED || status === OrderStatus.REFUNDED) {
    return true;
  }
  if (status === OrderStatus.PICKED_UP && (type === OrderType.PICKUP || type === OrderType.DINE_IN)) {
    return true;
  }
  return false;
}

// In-flight sort priority: things needing attention first.
const IN_FLIGHT_PRIORITY: Record<string, number> = {
  PENDING: 0,
  CONFIRMED: 1,
  PREPARING: 2,
  READY: 3,
  PICKED_UP: 4,
};

function sortTodayOrders<O extends { type: OrderType; status: OrderStatus; createdAt: Date }>(orders: O[]): O[] {
  return orders.slice().sort((a, b) => {
    const aTerm = isTerminalForType(a.type, a.status);
    const bTerm = isTerminalForType(b.type, b.status);
    if (aTerm !== bTerm) return aTerm ? 1 : -1;
    if (aTerm) {
      // finished: most recent first
      return b.createdAt.getTime() - a.createdAt.getTime();
    }
    // in-flight: status priority, then oldest-first within tier
    const pa = IN_FLIGHT_PRIORITY[a.status] ?? 99;
    const pb = IN_FLIGHT_PRIORITY[b.status] ?? 99;
    if (pa !== pb) return pa - pb;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });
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
