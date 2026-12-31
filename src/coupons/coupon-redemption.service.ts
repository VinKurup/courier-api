import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, type Coupon } from 'src/generated/prisma/client';
import { lineUnitPriceInCents } from 'src/dispatch/price-order-items';
import { splitInProportion } from 'src/tax/order-tax';
import { isCouponLive } from './coupons.service';
import type { CouponItemRestrictions, CouponFreeItem, CouponCustomerEligibility } from './entities/coupon.entity';

export interface CouponQuoteItem {
  menuItemId?: string;
  quantity: number;
  /** Without extras. */
  unitPriceInCents: number;
  modifiers?: { priceInCents: number; quantity: number }[];
}

export interface CouponQuoteInput {
  organizationId: string;
  code: string;
  items: CouponQuoteItem[];
  subtotalInCents: number;
  /** Pass when known (signed-in checkout or after customer resolution in createOrder).
   *  Null/undefined skips perCustomerLimit. */
  customerId?: string | null;
  /** The signed-in shopper. Without it, promos for members or past customers are refused at checkout. */
  accountId?: string;
}

export interface CouponQuoteResult {
  coupon: Coupon;
  discountInCents: number;
  /** The discount per item, in the order of `items`. All 0 when it's on the whole order. */
  lineDiscountsInCents: number[];
}

/**
 * Both a Prisma client and a transaction client expose the same model methods
 * we use (findUnique, findMany, count, create, update). Accept either so this
 * service can be called from a preview endpoint (regular client) or inside
 * the createOrder transaction.
 */
type PrismaLike = PrismaService | Prisma.TransactionClient;

/** Whether checkout refuses this promo for guests: its gates read the shopper's account or history. */
export function requiresSignIn(eligibility: CouponCustomerEligibility | null): boolean {
  return (
    !!eligibility?.requireMember ||
    eligibility?.minLifetimeOrders != null ||
    eligibility?.minLoyaltyPoints != null ||
    !!eligibility?.hasReviewed
  );
}

/**
 * Validates a coupon code against a cart and computes the discount. Pure
 * read-only on `quote()`. Side effects (CouponUsage insert + usageCount
 * increment) live on `recordUsage()` and must run inside the same transaction
 * as order creation.
 */
@Injectable()
export class CouponRedemptionService {
  constructor(private readonly prisma: PrismaService) {}

  async quote(args: CouponQuoteInput, client?: PrismaLike): Promise<CouponQuoteResult> {
    const db = client ?? this.prisma;
    const code = args.code.trim().toUpperCase();
    if (!code) throw new BadRequestException('Promo code is required');

    const coupon = await db.coupon.findUnique({
      where: { organizationId_code: { organizationId: args.organizationId, code } },
    });
    if (!coupon) throw new BadRequestException('Promo code not found');
    if (!isCouponLive(coupon)) {
      throw new BadRequestException('Promo code is not active');
    }
    if (coupon.maxUsages != null && coupon.usageCount >= coupon.maxUsages) {
      throw new BadRequestException('Promo code has reached its usage limit');
    }
    if (coupon.perCustomerLimit != null && args.customerId) {
      const used = await db.couponUsage.count({
        where: { couponId: coupon.id, customerId: args.customerId, releasedAt: null },
      });
      if (used >= coupon.perCustomerLimit) {
        throw new BadRequestException('You have reached the per-customer limit on this promo');
      }
    }
    await this.checkCustomerEligibility(db, coupon, args.customerId, args.accountId);
    if (coupon.minOrderInCents != null && args.subtotalInCents < coupon.minOrderInCents) {
      const min = (coupon.minOrderInCents / 100).toFixed(2);
      throw new BadRequestException(`Order must be at least $${min} to use this promo`);
    }

    const { lineTotals, restricted } = await this.computeEligibleLineTotals(db, coupon, args.items);
    const eligibleSubtotal = lineTotals.reduce((sum, t) => sum + t, 0);
    if (eligibleSubtotal === 0 && coupon.discountType !== 'BOGO') {
      throw new BadRequestException('Promo does not apply to any items in your cart');
    }

    let discountInCents = 0;
    if (coupon.discountType === 'PERCENTAGE') {
      discountInCents = Math.floor((eligibleSubtotal * coupon.discountValue) / 100);
    } else if (coupon.discountType === 'FIXED_AMOUNT') {
      discountInCents = Math.min(coupon.discountValue, eligibleSubtotal);
    } else if (coupon.discountType === 'BOGO') {
      discountInCents = this.computeBogoDiscount(coupon, args.items);
    }

    discountInCents = Math.min(discountInCents, args.subtotalInCents);
    if (discountInCents <= 0) {
      throw new BadRequestException('Promo does not produce a discount on this order');
    }

    let lineDiscountsInCents = args.items.map(() => 0);
    if (coupon.discountType === 'BOGO') {
      const freeItem = coupon.freeItem as CouponFreeItem | null;
      const line = args.items.findIndex((it) => it.menuItemId === freeItem?.menuItemId);
      lineDiscountsInCents[line] = discountInCents;
    } else if (restricted) {
      lineDiscountsInCents = splitInProportion(discountInCents, lineTotals);
    }

    return { coupon, discountInCents, lineDiscountsInCents };
  }

  async recordUsage(
    tx: Prisma.TransactionClient,
    args: { couponId: string; orderId: string; customerId: string | null; amountInCents: number },
  ): Promise<void> {
    await tx.couponUsage.create({
      data: {
        couponId: args.couponId,
        orderId: args.orderId,
        customerId: args.customerId,
        amountInCents: args.amountInCents,
      },
    });
    await tx.coupon.update({
      where: { id: args.couponId },
      data: { usageCount: { increment: 1 } },
    });
  }

  /** Give the code back after a cancelled order. Safe to repeat: a use is only released once. */
  async releaseUsage(orderId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const usage = await tx.couponUsage.findFirst({ where: { orderId, releasedAt: null } });
      if (!usage) return;
      const { count } = await tx.couponUsage.updateMany({
        where: { id: usage.id, releasedAt: null },
        data: { releasedAt: new Date() },
      });
      if (count > 0) {
        await tx.coupon.update({ where: { id: usage.couponId }, data: { usageCount: { decrement: 1 } } });
      }
    });
  }

  /**
   * Audience gates (members-only, first-order-only, loyalty thresholds) live
   * on `coupon.customerEligibility`. All set gates are AND'd. Mirrors the
   * `perCustomerLimit` pattern: skipped when customerId is not provided
   * (preview / pre-checkout), enforced at checkout.
   */
  private async checkCustomerEligibility(
    db: PrismaLike,
    coupon: Coupon,
    customerId: string | null | undefined,
    accountId: string | undefined,
  ): Promise<void> {
    const eligibility = coupon.customerEligibility as CouponCustomerEligibility | null;
    if (!eligibility) return;
    if (!customerId) return;

    const customer = await db.customer.findUnique({
      where: { id: customerId },
      select: { totalOrders: true, loyaltyPoints: true, accountId: true },
    });
    if (!customer) {
      throw new BadRequestException('This promo requires a customer record');
    }

    if (eligibility.firstOrderOnly && customer.totalOrders > 0) {
      throw new BadRequestException('This promo is for first-time orders only');
    }
    // "Member" = has an account with this restaurant (accountId is the signed-in
    // shopper's Clerk id, stamped on the Customer row at checkout). A guest who
    // has ordered before still has no account, so gate on accountId, not orders.
    const isSignedIn = !!accountId && customer.accountId === accountId;
    if (eligibility.requireMember && !isSignedIn) {
      throw new BadRequestException('This promo is for members — sign in to use it');
    }
    // The gates below read the customer's history, and a guest's row was found by a typed email.
    if (requiresSignIn(eligibility) && !isSignedIn) {
      throw new BadRequestException('Sign in to use this promo');
    }
    if (eligibility.minLifetimeOrders != null && customer.totalOrders < eligibility.minLifetimeOrders) {
      throw new BadRequestException(
        `This promo requires ${eligibility.minLifetimeOrders}+ prior order${eligibility.minLifetimeOrders === 1 ? '' : 's'}`,
      );
    }
    if (eligibility.minLoyaltyPoints != null && customer.loyaltyPoints < eligibility.minLoyaltyPoints) {
      throw new BadRequestException(`This promo requires ${eligibility.minLoyaltyPoints}+ loyalty points`);
    }
    // "hasReviewed" = the customer has left at least one review for this org.
    // Counts any review regardless of moderation state — the reward shouldn't
    // wait on a moderator. The Review table is owned by the reviews feature;
    // we only read a count here, keeping the modules decoupled.
    if (eligibility.hasReviewed) {
      const reviewCount = await db.review.count({
        where: { customerId, organizationId: coupon.organizationId },
      });
      if (reviewCount === 0) {
        throw new BadRequestException('This promo is for customers who have left a review');
      }
    }
  }

  /** Each item's total, or 0 where the coupon doesn't apply to it. */
  private async computeEligibleLineTotals(
    db: PrismaLike,
    coupon: Coupon,
    items: CouponQuoteItem[],
  ): Promise<{ lineTotals: number[]; restricted: boolean }> {
    const lineTotal = (it: CouponQuoteItem) =>
      lineUnitPriceInCents({ unitPriceInCents: it.unitPriceInCents, modifiers: it.modifiers ?? [] }) * it.quantity;

    const restrictions = coupon.itemRestrictions as CouponItemRestrictions | null;
    const noRestrictions =
      !restrictions ||
      ((!restrictions.menuItemIds || restrictions.menuItemIds.length === 0) &&
        (!restrictions.categoryIds || restrictions.categoryIds.length === 0));

    if (noRestrictions) {
      return { lineTotals: items.map(lineTotal), restricted: false };
    }

    const allowedItemIds = new Set(restrictions?.menuItemIds ?? []);
    if (restrictions?.categoryIds?.length) {
      const fromCategories = await db.menuItem.findMany({
        where: {
          categories: { some: { categoryId: { in: restrictions.categoryIds } } },
        },
        select: { id: true },
      });
      for (const m of fromCategories) allowedItemIds.add(m.id);
    }

    return {
      lineTotals: items.map((it) => (it.menuItemId && allowedItemIds.has(it.menuItemId) ? lineTotal(it) : 0)),
      restricted: true,
    };
  }

  private computeBogoDiscount(coupon: Coupon, items: CouponQuoteItem[]): number {
    const freeItem = coupon.freeItem as CouponFreeItem | null;
    if (!freeItem?.menuItemId) {
      throw new BadRequestException('Promo configuration error: missing free item');
    }
    const inCart = items.find((it) => it.menuItemId === freeItem.menuItemId);
    if (!inCart || inCart.quantity < freeItem.quantity) {
      throw new BadRequestException('Add the qualifying item to your cart to use this promo');
    }
    return Math.floor((inCart.unitPriceInCents * freeItem.quantity * coupon.discountValue) / 100);
  }
}
