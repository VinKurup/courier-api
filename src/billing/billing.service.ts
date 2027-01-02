import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import Stripe from 'stripe';
import { PrismaService } from 'src/prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/stripe/stripe.module';
import { BillingInterval, PlanTier, Subscription, SubscriptionStatus } from 'src/generated/prisma/client';

type LookupKey = 'pilot' | 'base_monthly' | 'base_yearly' | 'pro_monthly' | 'pro_yearly';

const LOOKUP_TO_PLAN: Record<LookupKey, { planTier: PlanTier; interval: BillingInterval }> = {
  // Pilot is the Base product at a promo price ($99) — same feature tier, identified by its Stripe price.
  pilot: { planTier: PlanTier.BASE, interval: BillingInterval.MONTH },
  base_monthly: { planTier: PlanTier.BASE, interval: BillingInterval.MONTH },
  base_yearly: { planTier: PlanTier.BASE, interval: BillingInterval.YEAR },
  pro_monthly: { planTier: PlanTier.PRO, interval: BillingInterval.MONTH },
  pro_yearly: { planTier: PlanTier.PRO, interval: BillingInterval.YEAR },
};

const STRIPE_STATUS_TO_DB: Record<Stripe.Subscription.Status, SubscriptionStatus> = {
  trialing: SubscriptionStatus.TRIALING,
  active: SubscriptionStatus.ACTIVE,
  past_due: SubscriptionStatus.PAST_DUE,
  canceled: SubscriptionStatus.CANCELED,
  unpaid: SubscriptionStatus.UNPAID,
  incomplete: SubscriptionStatus.INCOMPLETE,
  incomplete_expired: SubscriptionStatus.INCOMPLETE_EXPIRED,
  paused: SubscriptionStatus.PAUSED,
};

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  private readonly priceIdCache = new Map<LookupKey, string>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
  ) {}

  /** Read the current org's subscription from our DB (source of truth, populated by webhooks). */
  async getSubscription(orgId: string): Promise<Subscription | null> {
    return this.prisma.subscription.findUnique({ where: { organizationId: orgId } });
  }

  /**
   * Legacy string accessor used by AuthGuard / PlansGuard.
   * - 'base' | 'pro' — active or trialing subscription
   * - 'starter' — no subscription row yet (legacy / pre-billing orgs)
   * - 'free'    — subscription exists but is past_due/canceled/etc → guarded features blocked
   *
   * Called from AuthService on every auth, so it MUST NOT throw — a billing
   * outage or missing table would otherwise lock every operator out of the app.
   * On any error we fall back to 'starter' (permissive) and log.
   */
  async resolvePlan(orgId: string): Promise<string> {
    try {
      const sub = await this.getSubscription(orgId);
      if (!sub) return 'starter';
      if (sub.status === SubscriptionStatus.TRIALING || sub.status === SubscriptionStatus.ACTIVE) {
        return sub.planTier.toLowerCase();
      }
      return 'free';
    } catch (err) {
      this.logger.error(`resolvePlan failed for org ${orgId}: ${(err as Error).message}`);
      return 'starter';
    }
  }

  async createCheckoutSession(args: {
    orgId: string;
    lookupKey: LookupKey;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ url: string }> {
    if (LOOKUP_TO_PLAN[args.lookupKey].planTier === PlanTier.PRO) {
      throw new BadRequestException('Pro plan is not yet available');
    }

    const existing = await this.getSubscription(args.orgId);
    if (existing && existing.status !== SubscriptionStatus.CANCELED) {
      throw new BadRequestException(
        'Organization already has an active subscription — use the customer portal to change plans.',
      );
    }

    const customerId = await this.ensureCustomer(args.orgId);
    const priceId = await this.resolvePriceId(args.lookupKey);

    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      subscription_data: {
        // No Stripe trial — operators are onboarded sub-free first, then subscribed
        // at $99/mo which bills immediately. The pre-subscription period is the trial.
        metadata: { organizationId: args.orgId },
      },
      metadata: { organizationId: args.orgId, lookupKey: args.lookupKey },
      allow_promotion_codes: true,
      success_url: args.successUrl,
      cancel_url: args.cancelUrl,
    });

    if (!session.url) {
      throw new Error('Stripe did not return a Checkout Session URL');
    }
    return { url: session.url };
  }

  async createPortalSession(args: { orgId: string; returnUrl: string }): Promise<{ url: string }> {
    const org = await this.prisma.organization.findUnique({ where: { id: args.orgId } });
    if (!org) throw new NotFoundException('Organization not found');
    if (!org.stripeCustomerId) {
      throw new BadRequestException('No Stripe customer for this organization — subscribe first');
    }
    const session = await this.stripe.billingPortal.sessions.create({
      customer: org.stripeCustomerId,
      return_url: args.returnUrl,
    });
    return { url: session.url };
  }

  /** Webhook entrypoint for subscription lifecycle events. Safe to repeat. */
  async handleSubscriptionEvent(eventSub: Stripe.Subscription): Promise<void> {
    // Stripe can resend an event days later, so save the subscription as it is now.
    const stripeSub = await this.stripe.subscriptions.retrieve(eventSub.id);
    // The org may have a newer subscription by now. This only touches the cancelled one.
    if (stripeSub.status === 'canceled') return this.handleSubscriptionDeleted(stripeSub);

    const orgId = await this.resolveOrgIdFromSubscription(stripeSub);
    if (!orgId) {
      this.logger.warn(
        `Subscription ${stripeSub.id} has no organizationId in metadata and no matching Stripe customer in DB — skipping`,
      );
      return;
    }

    const item = stripeSub.items.data[0];
    if (!item) {
      this.logger.warn(`Subscription ${stripeSub.id} has no items — skipping`);
      return;
    }
    const lookupKey = item.price.lookup_key as LookupKey | null;
    if (!lookupKey || !(lookupKey in LOOKUP_TO_PLAN)) {
      this.logger.warn(`Subscription ${stripeSub.id} price has unknown lookup_key "${lookupKey}" — skipping`);
      return;
    }
    const { planTier, interval } = LOOKUP_TO_PLAN[lookupKey];

    const periodEnd = item.current_period_end;

    const data = {
      stripeSubscriptionId: stripeSub.id,
      stripeCustomerId: stripeSub.customer as string,
      stripePriceId: item.price.id,
      planTier,
      interval,
      status: STRIPE_STATUS_TO_DB[stripeSub.status],
      currentPeriodEnd: new Date(periodEnd * 1000),
      trialEnd: stripeSub.trial_end ? new Date(stripeSub.trial_end * 1000) : null,
      cancelAtPeriodEnd: stripeSub.cancel_at_period_end,
    };

    await this.prisma.subscription.upsert({
      where: { organizationId: orgId },
      update: data,
      create: { organizationId: orgId, ...data },
    });

    this.logger.log(`Synced subscription ${stripeSub.id} for org ${orgId}: ${planTier}/${interval} (${data.status})`);
  }

  /** When Stripe deletes a subscription (period end after cancel), mark it CANCELED. */
  async handleSubscriptionDeleted(stripeSub: Stripe.Subscription): Promise<void> {
    const { count } = await this.prisma.subscription.updateMany({
      where: { stripeSubscriptionId: stripeSub.id },
      data: { status: SubscriptionStatus.CANCELED, cancelAtPeriodEnd: false },
    });
    if (count === 0) this.logger.warn(`Tried to mark unknown subscription ${stripeSub.id} as canceled`);
  }

  /**
   * Capture the org → stripeCustomerId link as soon as Checkout completes,
   * in case it isn't already set. (subscription.created will follow.)
   */
  async handleCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
    const orgId = session.metadata?.organizationId;
    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
    if (!orgId || !customerId) return;
    await this.prisma.organization
      .update({
        where: { id: orgId },
        data: { stripeCustomerId: customerId },
      })
      .catch(() => {
        // Already linked or org gone; not fatal.
      });
  }

  // ─── internals ────────────────────────────────────────────────────────────

  private async ensureCustomer(orgId: string): Promise<string> {
    const org = await this.prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) throw new NotFoundException('Organization not found');
    if (org.stripeCustomerId) return org.stripeCustomerId;

    const customer = await this.stripe.customers.create({
      metadata: { organizationId: orgId },
    });
    await this.prisma.organization.update({
      where: { id: orgId },
      data: { stripeCustomerId: customer.id },
    });
    return customer.id;
  }

  private async resolvePriceId(lookupKey: LookupKey): Promise<string> {
    const cached = this.priceIdCache.get(lookupKey);
    if (cached) return cached;
    const prices = await this.stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
    const price = prices.data[0];
    if (!price) {
      throw new Error(`No active Stripe price with lookup_key "${lookupKey}" — create it in the Stripe dashboard`);
    }
    this.priceIdCache.set(lookupKey, price.id);
    return price.id;
  }

  private async resolveOrgIdFromSubscription(stripeSub: Stripe.Subscription): Promise<string | null> {
    const metaOrgId = stripeSub.metadata?.organizationId;
    if (metaOrgId) return metaOrgId;
    const customerId = stripeSub.customer as string;
    const org = await this.prisma.organization.findUnique({ where: { stripeCustomerId: customerId } });
    return org?.id ?? null;
  }
}
