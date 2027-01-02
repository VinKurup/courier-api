import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import Stripe from 'stripe';
import { PrismaService } from 'src/prisma/prisma.service';
import { DispatchService } from 'src/dispatch/dispatch.service';
import { RestaurantAvailabilityService } from 'src/restaurants/restaurant-availability.service';
import { validatePickupTime } from './pickup-time';
import { CreateOrderDto } from 'src/dispatch/dto/create-order.dto';
import { Order, OrderStatus, OrderType, PaymentMethod, PaymentStatus } from 'src/generated/prisma/client';
import { STRIPE_CLIENT } from 'src/stripe/stripe.module';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { OrderEventsService } from 'src/order-events/order-events.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { signOrderToken } from '../reviews/review-token';

export type CheckoutResult =
  | {
      orderId: string;
      paymentMethod: 'IN_STORE';
      totalInCents: number;
      discountInCents: number;
      reviewToken?: string;
    }
  | {
      orderId: string;
      paymentMethod: 'ONLINE';
      clientSecret: string;
      paymentIntentId: string;
      totalInCents: number;
      discountInCents: number;
      reviewToken?: string;
    };

/** The item change a refund is for. A quantity only goes down, so each starting quantity is changed once. */
export interface ItemChange {
  itemId: string;
  fromQuantity: number;
  toQuantity: number;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: PrismaService,
    @Inject(forwardRef(() => DispatchService))
    private dispatchService: DispatchService,
    private loyalty: LoyaltyService,
    private events: OrderEventsService,
    private realtime: RealtimeService,
    private restaurantAvailability: RestaurantAvailabilityService,
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
  ) {}

  /**
   * Create a Stripe Connect Account Link for restaurant onboarding.
   * If the org doesn't yet have a Connect account, one is created.
   * Returns a hosted Stripe URL that the restaurant follows to complete KYC.
   */
  async createConnectOnboardingLink(
    organizationId: string,
    refreshUrl: string,
    returnUrl: string,
  ): Promise<{ url: string }> {
    const org = await this.prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new NotFoundException('Organization not found');

    let accountId = org.stripeConnectAccountId;
    if (!accountId) {
      const account = await this.stripe.accounts.create({
        type: 'express',
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
        metadata: { organizationId },
      });
      accountId = account.id;
      await this.prisma.organization.update({
        where: { id: organizationId },
        data: { stripeConnectAccountId: accountId },
      });
    }

    const link = await this.stripe.accountLinks.create({
      account: accountId,
      refresh_url: refreshUrl,
      return_url: returnUrl,
      type: 'account_onboarding',
    });

    return { url: link.url };
  }

  /**
   * Get the current Connect onboarding status for an organization.
   */
  async getConnectStatus(organizationId: string): Promise<{
    connected: boolean;
    onboardingComplete: boolean;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    detailsSubmitted: boolean;
    requirements?: string[];
  }> {
    const org = await this.prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new NotFoundException('Organization not found');

    if (!org.stripeConnectAccountId) {
      return {
        connected: false,
        onboardingComplete: false,
        chargesEnabled: false,
        payoutsEnabled: false,
        detailsSubmitted: false,
      };
    }

    const account = await this.stripe.accounts.retrieve(org.stripeConnectAccountId);
    const onboardingComplete = !!account.charges_enabled && !!account.details_submitted;

    if (onboardingComplete && !org.stripeConnectOnboardedAt) {
      await this.prisma.organization.update({
        where: { id: organizationId },
        data: { stripeConnectOnboardedAt: new Date() },
      });
    }

    return {
      connected: true,
      onboardingComplete,
      chargesEnabled: !!account.charges_enabled,
      payoutsEnabled: !!account.payouts_enabled,
      detailsSubmitted: !!account.details_submitted,
      requirements: account.requirements?.currently_due ?? [],
    };
  }

  /**
   * Customer checkout — creates the order and (for ONLINE) a Stripe PaymentIntent.
   *
   * IN_STORE: order created with paymentStatus=PENDING; customer pays at counter.
   *           Dispatch happens immediately (no payment to wait for).
   * ONLINE:   order created with paymentStatus=PENDING; PaymentIntent created
   *           with metadata.orderId. Storefront confirms via Payment Element.
   *           The webhook (`payment_intent.succeeded`) marks captured + dispatches.
   *
   * Uses Stripe Connect destination charges: restaurant's connected account
   * receives the funds, platform takes no application fee in v1.
   */
  async checkout(dto: CreateOrderDto, opts?: { accountId?: string }): Promise<CheckoutResult> {
    if (!dto.paymentMethod) {
      throw new BadRequestException('paymentMethod is required');
    }

    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: dto.restaurantId },
      include: { organization: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    // Orders for a POS are pickup only and paid at the counter.
    if (restaurant.posEnabled && dto.type !== OrderType.PICKUP) {
      throw new BadRequestException('This restaurant only takes pickup orders');
    }
    const acceptedMethods = restaurant.posEnabled ? [PaymentMethod.IN_STORE] : restaurant.acceptedPaymentMethods;
    if (!acceptedMethods.includes(dto.paymentMethod)) {
      throw new BadRequestException(`This restaurant does not accept ${dto.paymentMethod} payments`);
    }

    if (dto.paymentMethod === PaymentMethod.ONLINE && !restaurant.organization.stripeConnectAccountId) {
      throw new BadRequestException(
        'Restaurant has not completed Stripe Connect onboarding — cannot accept online payments',
      );
    }

    // Scheduled pickup: later today, >= now + 20 min, before close. ASAP leaves it unset.
    const now = new Date();
    const open = await this.restaurantAvailability.isOpenAt(restaurant.id, now);
    if (open.paused) {
      throw new BadRequestException('Online ordering is paused. Please try again in a few minutes');
    }
    if (dto.scheduledFor) {
      const at = validatePickupTime(dto.scheduledFor, now, open);
      dto = { ...dto, scheduledFor: at!.toISOString() };
    } else if (!open.isOpen) {
      throw new BadRequestException("We're closed right now, so we can't take your order");
    }

    const order = await this.dispatchService.createOrder(dto, { accountId: opts?.accountId });

    if (dto.paymentMethod === PaymentMethod.IN_STORE) {
      // No payment capture to wait for, so the points come off now. A failure
      // rejects the checkout before dispatch; a retry finds the same order.
      // For POS orders (acceptBy is set), createOrder has already taken them.
      if (!order.acceptBy && order.loyaltyRewardId && order.customerId && order.loyaltyPointsSpent > 0) {
        await this.loyalty.applyRedemption({
          customerId: order.customerId,
          rewardId: order.loyaltyRewardId,
          orderId: order.id,
          pointCost: order.loyaltyPointsSpent,
        });
      }
      await this.dispatchService.dispatchOrder(order.id);
      return {
        orderId: order.id,
        paymentMethod: 'IN_STORE',
        totalInCents: order.totalInCents,
        discountInCents: order.discountInCents,
        reviewToken: process.env.REVIEW_TOKEN_SECRET
          ? signOrderToken(order.id, process.env.REVIEW_TOKEN_SECRET, { now: Date.now(), ttlSeconds: 60 * 60 * 24 * 75 })
          : undefined,
      };
    }

    const paymentIntent = await this.stripe.paymentIntents.create(
      {
        amount: order.totalInCents,
        currency: 'cad',
        automatic_payment_methods: { enabled: true },
        metadata: { orderId: order.id },
        receipt_email: dto.customerEmail ?? undefined,
        transfer_data: {
          destination: restaurant.organization.stripeConnectAccountId!,
          amount: this.computeRestaurantTransferInCents(order),
        },
      },
      { idempotencyKey: `pi-create-${order.id}` },
    );

    await this.prisma.order.update({
      where: { id: order.id },
      data: { stripePaymentIntentId: paymentIntent.id },
    });

    return {
      orderId: order.id,
      paymentMethod: 'ONLINE',
      clientSecret: paymentIntent.client_secret!,
      paymentIntentId: paymentIntent.id,
      totalInCents: order.totalInCents,
      discountInCents: order.discountInCents,
      reviewToken: process.env.REVIEW_TOKEN_SECRET
        ? signOrderToken(order.id, process.env.REVIEW_TOKEN_SECRET, { now: Date.now(), ttlSeconds: 60 * 60 * 24 * 75 })
        : undefined,
    };
  }

  /**
   * The single payment-split seam: how much of a captured charge is routed to
   * the restaurant's connected account (the rest stays on the platform).
   *
   * TODAY: the restaurant receives the full total. Delivery isn't live, so
   * there's no courier to fund and tips are kitchen tips that belong to the
   * restaurant. Setting `transfer_data.amount` to the full total is equivalent
   * to omitting it — this is intentionally a no-op that creates the seam.
   *
   * WHEN COURIER DELIVERY GOES LIVE: carve out of the restaurant transfer the
   * two amounts the platform must retain to settle with the courier —
   *   - the driver tip on DELIVERY orders (forwarded to DoorDash/Uber), and
   *   - the customer delivery-fee line (funds `courierCostInCents`).
   * i.e. for DELIVERY: `total - tipInCents - deliveryFeeInCents`. Flip it on
   * here and nothing else in the charge path changes.
   */
  private computeRestaurantTransferInCents(order: Order): number {
    // Future (delivery live): for DELIVERY orders, retain the driver tip and
    // the delivery-fee line on the platform to settle with the courier —
    //   return order.totalInCents - order.tipInCents - order.deliveryFeeInCents;
    return order.totalInCents;
  }

  /**
   * Refund an online-paid order, fully or partially.
   *
   * Destination charges mean the platform owns the charge and the restaurant
   * holds the funds, so `reverse_transfer: true` is required — it claws the
   * refunded amount back out of the restaurant's connected balance. Without it
   * the zero-fee platform would eat every refund while the restaurant kept the
   * money. (IN_STORE orders never had a Stripe charge; those are refunded as
   * cash at the counter and can't come through here.)
   *
   * Partial-aware: `refundedInCents` is Stripe's running total; status flips to
   * PARTIALLY_REFUNDED until the full total is reached, then REFUNDED. A full
   * refund reverses the loyalty earn. The webhook (`charge.refunded`)
   * reconciles the same fields, so a dashboard-initiated refund converges to
   * the same state — both paths are idempotent.
   *
   * With `itemChange`, a retry of that change finds the refund already sent
   * instead of sending another.
   */
  async refundOrder(
    orderId: string,
    organizationId: string,
    opts: {
      amountInCents?: number;
      reason?: string;
      operatorId?: string;
      idempotencyKey?: string;
      itemChange?: ItemChange;
    },
  ): Promise<Order> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (!order || order.restaurant.organizationId !== organizationId) {
      throw new NotFoundException('Order not found');
    }
    if (order.paymentMethod !== PaymentMethod.ONLINE || !order.stripePaymentIntentId) {
      throw new BadRequestException('Only online-paid orders can be refunded through Stripe');
    }
    if (order.paymentStatus !== PaymentStatus.CAPTURED && order.paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED) {
      throw new BadRequestException(`Order is not in a refundable state (${order.paymentStatus})`);
    }

    const maxRefundable = order.totalInCents - order.refundedInCents;
    if (maxRefundable <= 0) {
      throw new BadRequestException('Order is already fully refunded');
    }

    // Default to the remaining balance (full refund of what's left).
    const amount = opts.amountInCents ?? maxRefundable;
    if (amount <= 0 || amount > maxRefundable) {
      throw new BadRequestException(`Refund amount must be between 1 and ${maxRefundable} cents`);
    }

    const refund =
      (opts.itemChange && (await this.findItemChangeRefund(order.stripePaymentIntentId, opts.itemChange))) ??
      (await this.createRefund(order.id, order.stripePaymentIntentId, amount, opts));

    const refundedTotal = (refund.charge as Stripe.Charge).amount_refunded;
    const fullyRefunded = await this.saveRefundedTotal(order, refundedTotal);
    const showAsRefunded = fullyRefunded && order.status !== OrderStatus.CANCELLED;

    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        refundReason: opts.reason ?? order.refundReason,
        refundedBy: opts.operatorId ?? order.refundedBy,
        ...(showAsRefunded ? { status: OrderStatus.REFUNDED } : {}),
      },
    });

    if (fullyRefunded) {
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
    }
    if (showAsRefunded) await this.realtime.emitOrderStatusById(order.id, OrderStatus.REFUNDED);

    await this.events.record({
      orderId: order.id,
      type: 'REFUND_ISSUED',
      actorId: opts.operatorId,
      payload: {
        amountInCents: refund.amount,
        cumulativeRefundedInCents: refundedTotal,
        fullyRefunded,
        reason: opts.reason ?? null,
        stripeRefundId: refund.id,
      },
    });

    this.logger.log(
      `Refunded ${refund.amount}¢ on order ${order.id} (refund ${refund.id}; ${refundedTotal}/${order.totalInCents} total) by operator ${opts.operatorId ?? 'unknown'}`,
    );
    return updated;
  }

  private async createRefund(
    orderId: string,
    paymentIntentId: string,
    amount: number,
    opts: { operatorId?: string; idempotencyKey?: string; itemChange?: ItemChange },
  ): Promise<Stripe.Refund> {
    const { itemChange } = opts;
    // Stable across retries: prefer the item change, then the caller-supplied key;
    // otherwise key on the (id, amount) — never on the mutable refundedInCents, which a
    // retry re-reads post-update and would otherwise turn into a second refund.
    // toQuantity is left out so that two people changing the same item at once can't both refund it.
    const key = itemChange
      ? `item-${itemChange.itemId}-${itemChange.fromQuantity}`
      : (opts.idempotencyKey ?? String(amount));
    try {
      return await this.stripe.refunds.create(
        {
          payment_intent: paymentIntentId,
          amount,
          reverse_transfer: true,
          expand: ['charge'],
          metadata: {
            orderId,
            operatorId: opts.operatorId ?? '',
            ...(itemChange && { itemChange: itemChangeLabel(itemChange) }),
          },
        },
        { idempotencyKey: `refund-${orderId}-${key}` },
      );
    } catch (err) {
      if (itemChange && err instanceof Stripe.errors.StripeIdempotencyError) {
        throw new ConflictException(
          'A refund was already sent for a different change to this item. Refresh the order. If the item still shows its old quantity, make the earlier change again.',
        );
      }
      throw err;
    }
  }

  /** The refund an earlier try of this item change already sent, if any. */
  private async findItemChangeRefund(paymentIntentId: string, change: ItemChange): Promise<Stripe.Refund | undefined> {
    const refunds = await this.stripe.refunds.list({
      payment_intent: paymentIntentId,
      limit: 100,
      expand: ['data.charge'],
    });
    return refunds.data.find((r) => r.metadata?.itemChange === itemChangeLabel(change));
  }

  /**
   * Save Stripe's running refund total and return whether it covers the order.
   * A smaller total is from an older refund or event, so it never replaces a larger one.
   */
  private async saveRefundedTotal(order: Order, refundedInCents: number): Promise<boolean> {
    const fullyRefunded = refundedInCents >= order.totalInCents;
    await this.prisma.order.updateMany({
      where: { id: order.id, refundedInCents: { lt: refundedInCents } },
      data: {
        refundedInCents,
        refundedAt: new Date(),
        paymentStatus: fullyRefunded ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED,
      },
    });
    return fullyRefunded;
  }

  /**
   * Handle Stripe webhook events.
   * Called from the controller after signature verification.
   */
  async handleWebhookEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        await this.handlePaymentIntentSucceeded(event.data.object);
        break;
      }
      case 'payment_intent.payment_failed': {
        await this.handlePaymentIntentFailed(event.data.object);
        break;
      }
      case 'charge.refunded': {
        await this.handleChargeRefunded(event.data.object);
        break;
      }
      default:
        this.logger.debug(`Unhandled Stripe event: ${event.type}`);
    }
  }

  /**
   * Reconcile a refund from Stripe's side. Fires for refunds we issue via
   * `refundOrder` AND for refunds issued directly from the Stripe dashboard, so
   * the order's refund fields stay correct regardless of origin. Safe to repeat.
   */
  private async handleChargeRefunded(charge: Stripe.Charge): Promise<void> {
    const piId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (!piId) return;

    const order = await this.prisma.order.findFirst({ where: { stripePaymentIntentId: piId } });
    if (!order) {
      this.logger.warn(`charge.refunded for unknown PaymentIntent ${piId}`);
      return;
    }

    const fullyRefunded = await this.saveRefundedTotal(order, charge.amount_refunded);
    if (fullyRefunded) {
      // A cancelled order stays CANCELLED. Checked in the update itself, because the
      // cancel that issued this refund may be saving at the same moment.
      const { count } = await this.prisma.order.updateMany({
        where: { id: order.id, status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] } },
        data: { status: OrderStatus.REFUNDED },
      });
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
      if (count > 0) await this.realtime.emitOrderStatusById(order.id, OrderStatus.REFUNDED);
    }
    this.logger.log(
      `Reconciled refund on order ${order.id} from webhook (${charge.amount_refunded}/${order.totalInCents} total)`,
    );
  }

  private async handlePaymentIntentSucceeded(pi: Stripe.PaymentIntent): Promise<void> {
    const orderId = pi.metadata?.orderId;
    if (!orderId) {
      this.logger.warn(`PaymentIntent ${pi.id} succeeded without orderId in metadata`);
      return;
    }

    // FAILED too: after a declined card, the customer can pay with another one.
    const { count: justPaid } = await this.prisma.order.updateMany({
      where: { id: orderId, paymentStatus: { in: [PaymentStatus.PENDING, PaymentStatus.FAILED] } },
      data: { paymentStatus: PaymentStatus.CAPTURED, stripePaymentIntentId: pi.id, paidAt: new Date() },
    });

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        paymentStatus: true,
        paidAt: true,
        cancelledAt: true,
        customerId: true,
        loyaltyRewardId: true,
        loyaltyPointsSpent: true,
        restaurant: { select: { organizationId: true } },
      },
    });
    if (order?.paymentStatus !== PaymentStatus.CAPTURED) {
      this.logger.debug(`Order ${orderId} is refunded or missing; skipping`);
      return;
    }

    if (order.status === OrderStatus.CANCELLED) {
      // Only if it was cancelled before the payment. Cancelling a paid order without
      // a refund is the restaurant's choice. The times are for a retry of a failed refund.
      const cancelledFirst = order.paidAt && order.cancelledAt && order.cancelledAt < order.paidAt;
      if (justPaid || cancelledFirst) {
        await this.refundOrder(orderId, order.restaurant.organizationId, {
          reason: 'Paid after the order was cancelled',
        });
      }
      return;
    }

    // Already past PENDING: the restaurant has the order. Still PENDING: new, or an earlier
    // try stopped partway, so do the rest (again). Repeats take no extra points, and the
    // email and courier jobs are keyed by order.
    if (order.status !== OrderStatus.PENDING) return;

    if (order.loyaltyRewardId && order.customerId && order.loyaltyPointsSpent > 0) {
      try {
        await this.loyalty.applyRedemption({
          customerId: order.customerId,
          rewardId: order.loyaltyRewardId,
          orderId,
          pointCost: order.loyaltyPointsSpent,
        });
      } catch (err) {
        // Never let a redemption-debit failure block dispatch — the customer
        // paid and must get their order. The order keeps its stamped
        // loyaltyRewardId with no REDEMPTION ledger row, so a missed debit is
        // detectable and reconcilable later.
        this.logger.error(
          `applyRedemption failed for captured order ${orderId}; dispatching anyway`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }

    await this.dispatchService.dispatchOrder(orderId);
    this.logger.log(`Order ${orderId} paid (PaymentIntent ${pi.id}) and dispatched`);
  }

  private async handlePaymentIntentFailed(pi: Stripe.PaymentIntent): Promise<void> {
    const orderId = pi.metadata?.orderId;
    if (!orderId) return;

    // Only from PENDING: this event can arrive after the one for a second card that worked.
    await this.prisma.order.updateMany({
      where: { id: orderId, paymentStatus: PaymentStatus.PENDING },
      data: { paymentStatus: PaymentStatus.FAILED },
    });

    this.logger.log(`Payment attempt failed for order ${orderId} (PaymentIntent ${pi.id})`);
  }
}

function itemChangeLabel({ itemId, fromQuantity, toQuantity }: ItemChange): string {
  return `${itemId}:${fromQuantity}->${toQuantity}`;
}
