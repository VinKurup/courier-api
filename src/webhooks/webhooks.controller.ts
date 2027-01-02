import { Controller, Post, Req, Headers, BadRequestException, Logger, Inject } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import type { Request } from 'express';
import { Webhook } from 'svix';
import type Stripe from 'stripe';
import { Public } from 'src/auth/public.decorator';
import { OperatorsService } from 'src/operators/operators.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import { DoorDashService } from 'src/doordash/doordash.service';
import type { DoorDashWebhookEvent } from 'src/doordash/doordash.types';
import { UberDirectService } from 'src/uber-direct/uber-direct.service';
import type { UberDirectWebhookEvent } from 'src/uber-direct/uber-direct.types';
import { PrismaService } from 'src/prisma/prisma.service';
import { ShopperBridgeService } from 'src/auth/shopper-bridge.service';
import { STRIPE_CLIENT } from 'src/stripe/stripe.module';
import { BillingService } from 'src/billing/billing.service';
import { PaymentsService } from 'src/payments/payments.service';

interface ClerkWebhookEvent {
  type: string;
  data: {
    id: string;
    [key: string]: unknown;
  };
}

@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    private readonly operatorsService: OperatorsService,
    private readonly organizationsService: OrganizationsService,
    private readonly doorDashService: DoorDashService,
    private readonly uberDirectService: UberDirectService,
    private readonly prisma: PrismaService,
    private readonly shopperBridge: ShopperBridgeService,
    private readonly billingService: BillingService,
    private readonly paymentsService: PaymentsService,
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  /**
   * Single Stripe webhook endpoint. Handles all event types:
   *   - payment_intent.*           → order payment lifecycle (forwarded to PaymentsService)
   *   - charge.refunded            → order refunds, including ones made in Stripe (PaymentsService)
   *   - customer.subscription.*    → subscription lifecycle (BillingService)
   *   - checkout.session.completed → links Stripe customer to org early
   *
   * Stripe Dashboard webhook URL must point to /webhooks/stripe.
   * Signing secret: STRIPE_WEBHOOK_SECRET.
   */
  @Post('stripe')
  @Public()
  async handleStripeWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ): Promise<{ received: true }> {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      this.logger.error('STRIPE_WEBHOOK_SECRET not set');
      throw new BadRequestException('Webhook secret not configured');
    }
    const rawBody = req.rawBody;
    if (!rawBody) throw new BadRequestException('Missing raw body');
    if (!signature) throw new BadRequestException('Missing stripe-signature header');

    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch (err) {
      this.logger.warn(`Invalid Stripe webhook signature: ${(err as Error).message}`);
      throw new BadRequestException('Invalid webhook signature');
    }

    // Skips repeats of events that already succeeded. Two copies can still run at once, or
    // run again after a failure, so every handler below must be safe to repeat.
    const cacheKey = `stripe_event:${event.id}`;
    if (await this.cache.get<boolean>(cacheKey)) {
      this.logger.debug(`Duplicate Stripe event ${event.id} ignored`);
      return { received: true };
    }

    this.logger.log(`Stripe webhook: ${event.type} (${event.id})`);

    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.trial_will_end':
        await this.billingService.handleSubscriptionEvent(event.data.object);
        break;
      case 'customer.subscription.deleted':
        await this.billingService.handleSubscriptionDeleted(event.data.object);
        break;
      case 'checkout.session.completed':
        await this.billingService.handleCheckoutCompleted(event.data.object);
        break;
      case 'payment_intent.succeeded':
      case 'payment_intent.payment_failed':
      case 'charge.refunded':
        await this.paymentsService.handleWebhookEvent(event);
        break;
      case 'invoice.paid':
      case 'invoice.payment_failed':
        // Subscription state already syncs via customer.subscription.updated;
        // these arrive alongside (incl. the $0 trial-start invoice). No-op for now.
        break;
      default:
        this.logger.debug(`Unhandled Stripe event: ${event.type}`);
    }

    // Only now: if a handler threw, Stripe gets an error and sends the event again.
    await this.cache.set(cacheKey, true, 24 * 60 * 60 * 1000);
    return { received: true };
  }

  /** DoorDash Drive sends delivery status updates here. Idempotent on event_id. */
  @Post('doordash')
  @Public()
  async handleDoorDashWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-doordash-signature') signature: string,
  ): Promise<{ received: true }> {
    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    if (!this.doorDashService.verifyWebhookSignature(rawBody, signature)) {
      throw new BadRequestException('Invalid DoorDash webhook signature');
    }

    let event: DoorDashWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as DoorDashWebhookEvent;
    } catch {
      throw new BadRequestException('Malformed DoorDash webhook payload');
    }

    // Idempotency: short-circuit if we've already processed this event_id.
    if (event.event_id) {
      const cacheKey = `doordash_event:${event.event_id}`;
      const seen = await this.cache.get<boolean>(cacheKey);
      if (seen) {
        this.logger.debug(`Duplicate DoorDash event ${event.event_id} ignored`);
        return { received: true };
      }
      await this.cache.set(cacheKey, true, 24 * 60 * 60 * 1000);
    }

    this.logger.log(`DoorDash webhook: ${event.event_name} (${event.external_delivery_id})`);
    await this.doorDashService.handleEvent(event);
    return { received: true };
  }

  /**
   * Uber Direct sends delivery status updates here. Idempotent on event_id.
   * Signature header is `X-Postmates-Signature` (legacy header retained from
   * the Postmates platform that powers Uber Direct).
   */
  @Post('uber-direct')
  @Public()
  async handleUberDirectWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-postmates-signature') signature: string,
  ): Promise<{ received: true }> {
    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    if (!this.uberDirectService.verifyWebhookSignature(rawBody, signature)) {
      throw new BadRequestException('Invalid Uber Direct webhook signature');
    }

    let event: UberDirectWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as UberDirectWebhookEvent;
    } catch {
      throw new BadRequestException('Malformed Uber Direct webhook payload');
    }

    if (event.event_id) {
      const cacheKey = `uber_direct_event:${event.event_id}`;
      const seen = await this.cache.get<boolean>(cacheKey);
      if (seen) {
        this.logger.debug(`Duplicate Uber Direct event ${event.event_id} ignored`);
        return { received: true };
      }
      await this.cache.set(cacheKey, true, 24 * 60 * 60 * 1000);
    }

    const subject = event.data?.id ?? event.delivery_id ?? 'unknown';
    this.logger.log(`Uber Direct webhook: ${event.event_type} (${subject})`);
    await this.uberDirectService.handleEvent(event);
    return { received: true };
  }

  @Post('clerk')
  @Public()
  async handleClerkWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('svix-id') svixId: string,
    @Headers('svix-timestamp') svixTimestamp: string,
    @Headers('svix-signature') svixSignature: string,
  ): Promise<{ received: true }> {
    const secret = process.env.CLERK_WEBHOOK_SECRET;
    if (!secret) {
      this.logger.error('CLERK_WEBHOOK_SECRET is not set');
      throw new BadRequestException('Webhook secret not configured');
    }

    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    let event: ClerkWebhookEvent;
    try {
      const wh = new Webhook(secret);
      event = wh.verify(rawBody.toString('utf8'), {
        'svix-id': svixId,
        'svix-timestamp': svixTimestamp,
        'svix-signature': svixSignature,
      }) as ClerkWebhookEvent;
    } catch {
      throw new BadRequestException('Invalid webhook signature');
    }

    this.logger.log(`Clerk webhook: ${event.type} (${event.data.id})`);

    switch (event.type) {
      case 'user.created':
        await this.handleOperatorCreated(event.data.id);
        break;
      case 'user.deleted':
        await this.handleOperatorDeleted(event.data.id);
        break;
      case 'organization.created':
        await this.handleOrgCreated(event.data.id);
        break;
      case 'organization.deleted':
        await this.handleOrgDeleted(event.data.id);
        break;
      default:
        this.logger.debug(`Unhandled webhook type: ${event.type}`);
    }

    return { received: true };
  }

  /**
   * Shopper Clerk webhook (separate Clerk app from operators).
   * On `user.created`: no-op — `CustomerAccount` rows don't exist; Clerk is the
   * source of truth for shopper identity. We only learn about a shopper once
   * they actually order at a restaurant (which creates a `Customer` row).
   * On `user.deleted`: detach all `Customer` rows from the deleted Clerk ID,
   * preserving order history for the restaurant.
   */
  @Post('clerk-shopper')
  @Public()
  async handleShopperClerkWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('svix-id') svixId: string,
    @Headers('svix-timestamp') svixTimestamp: string,
    @Headers('svix-signature') svixSignature: string,
  ): Promise<{ received: true }> {
    const secret = process.env.SHOPPER_CLERK_WEBHOOK_SECRET;
    if (!secret) {
      this.logger.error('SHOPPER_CLERK_WEBHOOK_SECRET is not set');
      throw new BadRequestException('Webhook secret not configured');
    }

    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    let event: ClerkWebhookEvent;
    try {
      const wh = new Webhook(secret);
      event = wh.verify(rawBody.toString('utf8'), {
        'svix-id': svixId,
        'svix-timestamp': svixTimestamp,
        'svix-signature': svixSignature,
      }) as ClerkWebhookEvent;
    } catch {
      throw new BadRequestException('Invalid webhook signature');
    }

    this.logger.log(`Shopper Clerk webhook: ${event.type} (${event.data.id})`);

    if (event.type === 'user.deleted') {
      const result = await this.prisma.customer.updateMany({
        where: { accountId: event.data.id },
        data: { accountId: null },
      });
      this.logger.log(`Detached ${result.count} Customer row(s) from deleted shopper ${event.data.id}`);
      const revoked = await this.shopperBridge.revokeAllForShopper(event.data.id);
      if (revoked > 0) {
        this.logger.log(`Revoked ${revoked} bridge session(s) for deleted shopper ${event.data.id}`);
      }
    }

    // session.ended fires on explicit sign-out (not natural expiration).
    // Propagate the sign-out to every tenant origin where the shopper has an
    // active bridge session — otherwise they'd stay signed in on tenant
    // pages after signing out from the primary auth domain.
    if (event.type === 'session.ended' || event.type === 'session.removed' || event.type === 'session.revoked') {
      const userId = (event.data as { user_id?: string }).user_id;
      if (userId) {
        const revoked = await this.shopperBridge.revokeAllForShopper(userId);
        if (revoked > 0) {
          this.logger.log(`Revoked ${revoked} bridge session(s) for shopper ${userId} (${event.type})`);
        }
      }
    }

    return { received: true };
  }

  private async handleOperatorCreated(operatorId: string): Promise<void> {
    const existing = await this.operatorsService.findOne({ id: operatorId });
    if (existing) return;

    await this.operatorsService.create({
      id: operatorId,
      tags: ['default'],
    });

    this.logger.log(`Created operator ${operatorId} via webhook`);
  }

  private async handleOperatorDeleted(operatorId: string): Promise<void> {
    const existing = await this.operatorsService.findOne({ id: operatorId });
    if (!existing) return;
    await this.operatorsService.remove({ id: operatorId });
    await this.clearAuthCache();
    this.logger.log(`Deleted operator ${operatorId} via webhook`);
  }

  private async handleOrgCreated(orgId: string): Promise<void> {
    const existing = await this.organizationsService.findOne({ id: orgId });
    if (existing) return;
    await this.organizationsService.create({ id: orgId });
    this.logger.log(`Created organization ${orgId} via webhook`);
  }

  private async handleOrgDeleted(orgId: string): Promise<void> {
    const existing = await this.organizationsService.findOne({ id: orgId });
    if (!existing) return;
    await this.organizationsService.remove({ id: orgId });
    await this.clearAuthCache();
    this.logger.log(`Deleted organization ${orgId} via webhook`);
  }

  /** Flush all cached auth results so deleted users/orgs are rejected immediately */
  private async clearAuthCache(): Promise<void> {
    try {
      await (this.cache.stores[0] as unknown as { clear(): Promise<void> }).clear();
    } catch {
      this.logger.warn('Failed to clear auth cache — tokens will expire within 60s');
    }
  }
}
