import { Injectable, Logger, BadRequestException, NotFoundException, Inject } from '@nestjs/common';
import Stripe from 'stripe';
import { PrismaService } from 'src/prisma/prisma.service';
import { DispatchService } from 'src/dispatch/dispatch.service';
import { CreateOrderDto } from 'src/dispatch/dto/create-order.dto';
import { PaymentMethod, PaymentStatus } from 'src/generated/prisma/client';
import { STRIPE_CLIENT } from 'src/stripe/stripe.module';

export type CheckoutResult =
  | {
      orderId: string;
      paymentMethod: 'IN_STORE';
      totalInCents: number;
      discountInCents: number;
    }
  | {
      orderId: string;
      paymentMethod: 'ONLINE';
      clientSecret: string;
      paymentIntentId: string;
      totalInCents: number;
      discountInCents: number;
    };

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: PrismaService,
    private dispatchService: DispatchService,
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

    // Persist onboarded timestamp the first time we see it complete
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

    // Enforce per-restaurant accepted payment methods
    if (!restaurant.acceptedPaymentMethods.includes(dto.paymentMethod)) {
      throw new BadRequestException(`This restaurant does not accept ${dto.paymentMethod} payments`);
    }

    if (dto.paymentMethod === PaymentMethod.ONLINE && !restaurant.organization.stripeConnectAccountId) {
      throw new BadRequestException(
        'Restaurant has not completed Stripe Connect onboarding — cannot accept online payments',
      );
    }

    const order = await this.dispatchService.createOrder(dto, { accountId: opts?.accountId });

    if (dto.paymentMethod === PaymentMethod.IN_STORE) {
      // Nothing to charge now — kick off dispatch immediately.
      await this.dispatchService.dispatchOrder(order.id);
      return {
        orderId: order.id,
        paymentMethod: 'IN_STORE',
        totalInCents: order.totalInCents,
        discountInCents: order.discountInCents,
      };
    }

    // ONLINE: create PaymentIntent using the server-validated total (the order's
    // total may differ from dto.totalInCents if a coupon was applied).
    const paymentIntent = await this.stripe.paymentIntents.create(
      {
        amount: order.totalInCents,
        currency: 'cad',
        automatic_payment_methods: { enabled: true },
        metadata: { orderId: order.id },
        receipt_email: dto.customerEmail ?? undefined,
        // V1: zero platform fee. Restaurant gets the full charge (minus Stripe fees).
        transfer_data: {
          destination: restaurant.organization.stripeConnectAccountId!,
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
    };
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
      default:
        this.logger.debug(`Unhandled Stripe event: ${event.type}`);
    }
  }

  private async handlePaymentIntentSucceeded(pi: Stripe.PaymentIntent): Promise<void> {
    const orderId = pi.metadata?.orderId;
    if (!orderId) {
      this.logger.warn(`PaymentIntent ${pi.id} succeeded without orderId in metadata`);
      return;
    }

    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      this.logger.warn(`Order ${orderId} not found for succeeded PaymentIntent ${pi.id}`);
      return;
    }
    if (order.paymentStatus === PaymentStatus.CAPTURED) {
      this.logger.debug(`Order ${orderId} already captured, skipping`);
      return;
    }

    await this.prisma.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: PaymentStatus.CAPTURED,
        stripePaymentIntentId: pi.id,
        paidAt: new Date(),
      },
    });

    await this.dispatchService.dispatchOrder(orderId);

    this.logger.log(`Order ${orderId} paid (PaymentIntent ${pi.id}) and dispatched`);
  }

  private async handlePaymentIntentFailed(pi: Stripe.PaymentIntent): Promise<void> {
    const orderId = pi.metadata?.orderId;
    if (!orderId) return;

    await this.prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: PaymentStatus.FAILED },
    });

    this.logger.log(`Order ${orderId} payment failed (PaymentIntent ${pi.id})`);
  }

  /**
   * Construct and verify a Stripe webhook event from the raw body.
   */
  constructEvent(rawBody: Buffer, signature: string): Stripe.Event {
    return this.stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET!);
  }
}
