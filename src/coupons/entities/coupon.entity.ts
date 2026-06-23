import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Identifies which items on the menu a coupon applies to.
 * null on the Coupon = applies to the whole order (legacy default).
 */
export interface CouponItemRestrictions {
  menuItemIds?: string[];
  categoryIds?: string[];
}

/**
 * For BOGO coupons: identifies the discounted item.
 * `quantity` defaults to 1 — the customer gets `quantity` units of `menuItemId`
 * at `discountValue%` off (typically 100% = fully free).
 */
export interface CouponFreeItem {
  menuItemId: string;
  quantity: number;
}

/**
 * Gates WHO can redeem the coupon. All set sub-fields are AND'd together and
 * checked at checkout (when customerId is known). Preview / pre-checkout
 * validation does NOT enforce these — same pattern as `perCustomerLimit`.
 *
 * - `requireMember`: customer must have prior order history (totalOrders ≥ 1).
 * - `firstOrderOnly`: customer.totalOrders must be 0.
 * - `minLifetimeOrders`: customer.totalOrders must be ≥ N.
 * - `minLoyaltyPoints`: customer.loyaltyPoints must be ≥ N.
 * - `hasReviewed`: customer has submitted at least one review for this org.
 *   Counts any review regardless of moderation state, so the reward is never
 *   held hostage to moderation latency. Pair with `perCustomerLimit: 1` for
 *   "10% off, once, for reviewing".
 */
export interface CouponCustomerEligibility {
  requireMember?: boolean;
  firstOrderOnly?: boolean;
  minLifetimeOrders?: number;
  minLoyaltyPoints?: number;
  hasReviewed?: boolean;
}

export class CouponEntity {
  id: string;
  organizationId: string;
  code: string;
  description: string | null;

  @ApiProperty({ enum: ['PERCENTAGE', 'FIXED_AMOUNT', 'BOGO'] })
  discountType: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO';

  /** PERCENTAGE: 1-100 (% off). FIXED_AMOUNT: cents (1000 = $10.00). BOGO: 1-100 (% off freeItem; 100 = fully free). */
  discountValue: number;
  minOrderInCents: number | null;
  maxUsages: number | null;
  usageCount: number;
  perCustomerLimit: number | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  itemRestrictions: CouponItemRestrictions | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  freeItem: CouponFreeItem | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  customerEligibility: CouponCustomerEligibility | null;

  startsAt: Date | null;
  expiresAt: Date | null;
  isActive: boolean;
  createdAt: Date;
}

/**
 * The structured draft an operator confirms before a coupon is written.
 * Both the agent (CreateCouponDraft / UpdateCouponDraft) and the magic
 * composer (POST /v1/coupons/compose) stage drafts in this shape — the
 * dashboard renders it as a confirm card and the operator clicks Confirm.
 */
export class CouponDraftEntity {
  draftId: string;
  organizationId: string;

  /** Set when this draft updates an existing coupon. */
  updateOfCouponId?: string;

  code: string;
  description: string | null;

  @ApiProperty({ enum: ['PERCENTAGE', 'FIXED_AMOUNT', 'BOGO'] })
  discountType: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO';
  discountValue: number;
  minOrderInCents: number | null;
  maxUsages: number | null;
  perCustomerLimit: number | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  itemRestrictions: CouponItemRestrictions | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  freeItem: CouponFreeItem | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  customerEligibility: CouponCustomerEligibility | null;

  startsAt: string | null;
  expiresAt: string | null;

  /** A short human-readable summary of what this draft will do, for the confirm card. */
  summary: string;

  /**
   * Server-computed flags warning about high-impact configurations
   * (e.g. "FULL_DISCOUNT", "NO_EXPIRY", "UNLIMITED_USES", "BROAD_SCOPE").
   * Surfaced as chips on the confirm card; never block the operator.
   */
  riskFlags: string[];
}
