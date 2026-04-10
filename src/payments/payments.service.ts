import { Injectable, Logger } from '@nestjs/common';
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
   * Create a Stripe Checkout Session for an order.
   * The order is created immediately (paymentStatus=PENDING, dispatch deferred).
   * On successful payment, the webhook marks it paid and kicks off dispatch.
   */
  async createCheckoutSession(
    dto: CreateOrderDto,
    successUrl: string,
    cancelUrl: string,
  ): Promise<{ checkoutUrl: string; orderId: string }> {
    // Create the order without dispatching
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
