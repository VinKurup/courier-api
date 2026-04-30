import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import Stripe from 'stripe';
import { PrismaService } from 'src/prisma/prisma.service';
import { DispatchService } from 'src/dispatch/dispatch.service';
import { CreateOrderDto } from 'src/dispatch/dto/create-order.dto';
import { PaymentStatus } from 'src/generated/prisma/client';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly stripe: Stripe;

  constructor(
    private prisma: PrismaService,
    private dispatchService: DispatchService,
  ) {
    this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
  }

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
   * Create a Stripe Checkout Session for an order.
   * The order is created immediately (paymentStatus=PENDING, dispatch deferred).
   * On successful payment, the webhook marks it paid and kicks off dispatch.
   *
   * Uses Stripe Connect destination charges: the restaurant's connected account
   * receives the funds, the platform takes its fee via application_fee_amount,
   * and Stripe processing fees are deducted from the connected account's balance.
   */
  async createCheckoutSession(
    dto: CreateOrderDto,
    successUrl: string,
    cancelUrl: string,
  ): Promise<{ checkoutUrl: string; orderId: string }> {
    // Look up the restaurant's org to get the Connect account
    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: dto.restaurantId },
      include: { organization: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    if (!restaurant.organization.stripeConnectAccountId) {
      throw new BadRequestException('Restaurant has not completed Stripe Connect onboarding — cannot accept payments');
    }

    // V1: zero platform fee. Restaurant gets 100% of the customer's payment minus Stripe processing.
    // Revenue comes from monthly subscription billing on the platform's own Stripe account.
    const order = await this.dispatchService.createOrder(dto, { skipDispatch: true });

    // Build line items from the order for Stripe
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = dto.items.map((item) => {
      const modifierTotal = (item.modifiers ?? []).reduce((sum, m) => sum + m.priceInCents * (m.quantity ?? 1), 0);
      return {
        price_data: {
          currency: 'cad',
          product_data: { name: item.name },
          unit_amount: item.unitPriceInCents + Math.round(modifierTotal / item.quantity),
        },
        quantity: item.quantity,
      };
    });

    // Add delivery fee as a line item if charged
    if (dto.deliveryFeeInCents && dto.deliveryFeeInCents > 0) {
      lineItems.push({
        price_data: {
          currency: 'cad',
          product_data: { name: 'Delivery fee' },
          unit_amount: dto.deliveryFeeInCents,
        },
        quantity: 1,
      });
    }

    // Add tax as a line item
    if (dto.taxInCents && dto.taxInCents > 0) {
      lineItems.push({
        price_data: {
          currency: 'cad',
          product_data: { name: 'Tax' },
          unit_amount: dto.taxInCents,
        },
        quantity: 1,
      });
    }

    // Add tip as a line item if present
    if (dto.tipInCents && dto.tipInCents > 0) {
      lineItems.push({
        price_data: {
          currency: 'cad',
          product_data: { name: 'Tip' },
          unit_amount: dto.tipInCents,
        },
        quantity: 1,
      });
    }

    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
      metadata: { orderId: order.id },
      customer_email: dto.customerEmail ?? undefined,
      success_url: successUrl,
      cancel_url: cancelUrl,
      payment_intent_data: {
        // No application_fee_amount in v1 — restaurant gets the full charge.
        transfer_data: {
          destination: restaurant.organization.stripeConnectAccountId,
        },
      },
    });

    // Store the checkout session reference on the order
    await this.prisma.order.update({
      where: { id: order.id },
      data: { stripePaymentIntentId: session.id },
    });

    return {
      checkoutUrl: session.url!,
      orderId: order.id,
    };
  }

  /**
   * Handle Stripe webhook events.
   * Called from the controller after signature verification.
   */
  async handleWebhookEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        await this.handleCheckoutCompleted(session);
        break;
      }
      case 'checkout.session.expired': {
        const session = event.data.object;
        await this.handleCheckoutExpired(session);
        break;
      }
      default:
        this.logger.debug(`Unhandled Stripe event: ${event.type}`);
    }
  }

  private async handleCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
    const orderId = session.metadata?.orderId;
    if (!orderId) {
      this.logger.warn('Checkout session completed without orderId in metadata');
      return;
    }

    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      this.logger.warn(`Order ${orderId} not found for completed checkout`);
      return;
    }

    if (order.paymentStatus === PaymentStatus.CAPTURED) {
      this.logger.debug(`Order ${orderId} already captured, skipping`);
      return;
    }

    // Mark payment as captured
    await this.prisma.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: PaymentStatus.CAPTURED,
        stripePaymentIntentId: session.payment_intent as string,
        paidAt: new Date(),
      },
    });

    // Now dispatch the order
    await this.dispatchService.dispatchOrder(orderId);

    this.logger.log(`Order ${orderId} paid and dispatched`);
  }

  private async handleCheckoutExpired(session: Stripe.Checkout.Session): Promise<void> {
    const orderId = session.metadata?.orderId;
    if (!orderId) return;

    await this.prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: PaymentStatus.FAILED },
    });

    this.logger.log(`Order ${orderId} checkout expired`);
  }

  /**
   * Construct and verify a Stripe webhook event from the raw body.
   */
  constructEvent(rawBody: Buffer, signature: string): Stripe.Event {
    return this.stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET!);
  }
}
