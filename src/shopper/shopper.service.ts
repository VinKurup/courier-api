import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { getOutOfStock } from 'src/pos/out-of-stock';
import { SHOPPER_CLERK_CLIENT, ShopperClerkClient } from './shopper-clerk.provider';

export interface ShopperProfile {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  imageUrl: string | null;
}

@Injectable()
export class ShopperService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SHOPPER_CLERK_CLIENT) private readonly clerk: ShopperClerkClient,
  ) {}

  async getProfile(accountId: string): Promise<ShopperProfile> {
    const user = await this.clerk.users.getUser(accountId);
    return {
      id: user.id,
      email: user.primaryEmailAddress?.emailAddress ?? null,
      firstName: user.firstName ?? null,
      lastName: user.lastName ?? null,
      imageUrl: user.imageUrl ?? null,
    };
  }

  /** Null unless Clerk has checked that the shopper owns the address. Only this may link a customer row. */
  async getVerifiedEmail(accountId: string): Promise<string | null> {
    const { primaryEmailAddress: email } = await this.clerk.users.getUser(accountId);
    return email?.verification?.status === 'verified' ? email.emailAddress : null;
  }

  /** Orders across every restaurant the shopper has placed an order at. */
  async getOrders(accountId: string) {
    return this.prisma.order.findMany({
      where: { customer: { accountId } },
      include: {
        items: { include: { modifiers: true } },
        restaurant: { select: { id: true, name: true, slug: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Flip marketingOptIn for this shopper's Customer row at this org.
   *
   * Three cases:
   *  1. Customer exists by (orgId, accountId) → update in place.
   *  2. Customer exists by (orgId, email) from a prior guest order → backfill
   *     accountId AND flip opt-in.
   *  3. No Customer row yet → create a stub (firstName from Clerk) with opt-in.
   *     This is the post-signin path: a shopper signs in but hasn't ordered.
   *
   * The Clerk profile lookup is the source of truth for email + name —
   * the storefront never sends those, so a malicious caller can't spoof
   * an email to subscribe somebody else.
   */
  async setMarketingOptIn(
    accountId: string,
    organizationId: string,
    source: 'post-signin' | 'profile',
  ): Promise<{ ok: true; customerId: string }> {
    const existingByAccount = await this.prisma.customer.findFirst({
      where: { organizationId, accountId },
      select: { id: true, marketingOptIn: true },
    });
    if (existingByAccount) {
      if (!existingByAccount.marketingOptIn) {
        await this.prisma.customer.update({
          where: { id: existingByAccount.id },
          data: {
            marketingOptIn: true,
            marketingOptInAt: new Date(),
            marketingOptInSource: source,
          },
        });
      }
      return { ok: true, customerId: existingByAccount.id };
    }

    const [profile, email] = await Promise.all([this.getProfile(accountId), this.getVerifiedEmail(accountId)]);
    if (!email) {
      throw new Error('Cannot opt in — no verified email on file with auth provider');
    }

    const existingByEmail = await this.prisma.customer.findUnique({
      where: { organizationId_email: { organizationId, email } },
      select: { id: true, marketingOptIn: true },
    });
    if (existingByEmail) {
      await this.prisma.customer.update({
        where: { id: existingByEmail.id },
        data: {
          accountId,
          ...(existingByEmail.marketingOptIn
            ? {}
            : {
                marketingOptIn: true,
                marketingOptInAt: new Date(),
                marketingOptInSource: source,
              }),
        },
      });
      return { ok: true, customerId: existingByEmail.id };
    }

    const created = await this.prisma.customer.create({
      data: {
        organizationId,
        accountId,
        email,
        firstName: profile.firstName ?? 'there',
        lastName: profile.lastName ?? null,
        marketingOptIn: true,
        marketingOptInAt: new Date(),
        marketingOptInSource: source,
      },
    });
    return { ok: true, customerId: created.id };
  }

  /**
   * Whether the bridge-authed shopper has marketingOptIn=true on the Customer
   * row at this org. Returns false (not null) when no Customer row exists yet
   * — that's the same state for the storefront banner ("ask them").
   */
  async getMarketingOptInStatus(
    accountId: string,
    organizationId: string,
  ): Promise<{ optedIn: boolean; hasCustomerRow: boolean }> {
    const customer = await this.prisma.customer.findFirst({
      where: { organizationId, accountId },
      select: { marketingOptIn: true },
    });
    return {
      optedIn: customer?.marketingOptIn ?? false,
      hasCustomerRow: !!customer,
    };
  }

  /**
   * Loyalty balance for one org, scoped to the bridge session's tenant. Returns
   * an array (0 or 1 rows) so it mirrors {@link getLoyalty}'s shape — the
   * storefront filters client-side and treats a missing row as a 0 balance. We
   * scope to `organizationId` rather than reuse `getLoyalty` so a tenant-scoped
   * cookie never sees the shopper's balances at other restaurants.
   */
  async getLoyaltyForOrg(accountId: string, organizationId: string) {
    const customer = await this.prisma.customer.findFirst({
      where: { accountId, organizationId },
      select: {
        id: true,
        loyaltyPoints: true,
        totalOrders: true,
        totalSpentInCents: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!customer) return [];
    return [
      {
        customerId: customer.id,
        organizationId,
        loyaltyPoints: customer.loyaltyPoints,
        totalOrders: customer.totalOrders,
        totalSpentInCents: customer.totalSpentInCents,
      },
    ];
  }

  /**
   * Active, redeemable rewards for the checkout UI, scoped to the bridge
   * session's org. Filters to active rewards whose menu item is on the menu and in stock,
   * and flags affordability against the shopper's balance (0 if no row yet).
   */
  async getRedeemableRewardsForOrg(accountId: string, organizationId: string) {
    const program = await this.prisma.loyaltyProgram.findUnique({
      where: { organizationId },
      select: { id: true, isActive: true },
    });
    if (!program || !program.isActive) return { loyaltyPoints: 0, rewards: [] };

    const customer = await this.prisma.customer.findFirst({
      where: { accountId, organizationId },
      select: { loyaltyPoints: true },
      orderBy: { createdAt: 'asc' },
    });
    const loyaltyPoints = customer?.loyaltyPoints ?? 0;

    const { dishIds } = await getOutOfStock(this.prisma, { organizationId });
    const rewards = await this.prisma.loyaltyReward.findMany({
      where: {
        programId: program.id,
        isActive: true,
        menuItem: {
          status: 'ACTIVE',
          archivedAt: null,
          OR: [{ externalId: null }, { externalId: { notIn: dishIds } }],
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, name: true, pointCost: true, menuItemId: true },
    });

    return {
      loyaltyPoints,
      rewards: rewards.map((r) => ({ ...r, affordable: loyaltyPoints >= r.pointCost })),
    };
  }

  /** One row per restaurant the shopper has a Customer record at. */
  async getLoyalty(accountId: string) {
    const customers = await this.prisma.customer.findMany({
      where: { accountId },
      select: {
        id: true,
        loyaltyPoints: true,
        totalOrders: true,
        totalSpentInCents: true,
        organization: {
          select: {
            id: true,
            restaurants: { select: { id: true, name: true, slug: true } },
          },
        },
      },
    });
    return customers.map((c) => ({
      customerId: c.id,
      organizationId: c.organization.id,
      restaurants: c.organization.restaurants,
      loyaltyPoints: c.loyaltyPoints,
      totalOrders: c.totalOrders,
      totalSpentInCents: c.totalSpentInCents,
    }));
  }
}
