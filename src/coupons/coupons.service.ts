import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import type { Coupon, DiscountType, Prisma } from 'src/generated/prisma/client';
import { StorefrontCacheService } from 'src/storefronts/storefront-cache.service';
import type { CouponItemRestrictions, CouponFreeItem, CouponCustomerEligibility } from './entities/coupon.entity';

const DRAFT_TTL_MS = 10 * 60 * 1000;
const DRAFT_KEY_PREFIX = 'coupon-draft:';
const MAX_CODE_RETRIES = 5;

export interface CouponDraft {
  draftId: string;
  organizationId: string;
  /**
   * If set, this draft updates an existing coupon instead of creating one.
   * Confirm replaces fields on the existing record.
   */
  updateOfCouponId?: string;
  code: string;
  description: string | null;
  discountType: DiscountType;
  discountValue: number;
  minOrderInCents: number | null;
  maxUsages: number | null;
  perCustomerLimit: number | null;
  itemRestrictions: CouponItemRestrictions | null;
  freeItem: CouponFreeItem | null;
  customerEligibility: CouponCustomerEligibility | null;
  startsAt: string | null;
  expiresAt: string | null;
  summary: string;
  /** Server-computed warnings about high-impact configurations. Never blocking. */
  riskFlags: string[];
}

interface DraftInput {
  code?: string;
  description?: string;
  discountType: DiscountType;
  discountValue: number;
  minOrderInCents?: number | null;
  maxUsages?: number | null;
  perCustomerLimit?: number | null;
  itemRestrictions?: CouponItemRestrictions | null;
  freeItem?: CouponFreeItem | null;
  customerEligibility?: CouponCustomerEligibility | null;
  startsAt?: string | null;
  expiresAt?: string | null;
  updateOfCouponId?: string;
}

@Injectable()
export class CouponsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly storefrontCache: StorefrontCacheService,
  ) {}

  // ─── List / toggle / delete (admin-facing REST) ─────────────────────────

  async list(organizationId: string): Promise<Coupon[]> {
    return this.prisma.coupon.findMany({
      where: { organizationId },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async toggle(id: string, organizationId: string): Promise<Coupon> {
    const coupon = await this.prisma.coupon.findFirst({
      where: { id, organizationId },
    });
    if (!coupon) throw new NotFoundException('Coupon not found');
    const updated = await this.prisma.coupon.update({
      where: { id },
      data: { isActive: !coupon.isActive },
    });
    await this.storefrontCache.invalidateOrg(organizationId);
    return updated;
  }

  async delete(id: string, organizationId: string): Promise<Coupon> {
    const coupon = await this.prisma.coupon.findFirst({
      where: { id, organizationId },
    });
    if (!coupon) throw new NotFoundException('Coupon not found');
    const deleted = await this.prisma.coupon.delete({ where: { id } });
    await this.storefrontCache.invalidateOrg(organizationId);
    return deleted;
  }

  /**
   * Snapshot an existing coupon into an editable draft. The draft carries
   * `updateOfCouponId`, so confirming it updates the live coupon in place
   * rather than creating a new one. The composer loads this as a "prior draft"
   * so the operator can describe just the change ("limit 1 per customer") and
   * the unchanged fields — including the discount — are preserved.
   */
  async seedDraftFromCoupon(couponId: string, organizationId: string): Promise<CouponDraft> {
    const coupon = await this.prisma.coupon.findFirst({
      where: { id: couponId, organizationId },
    });
    if (!coupon) throw new NotFoundException('Coupon not found');

    return this.createDraft(organizationId, {
      updateOfCouponId: coupon.id,
      code: coupon.code,
      description: coupon.description ?? undefined,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      minOrderInCents: coupon.minOrderInCents,
      maxUsages: coupon.maxUsages,
      perCustomerLimit: coupon.perCustomerLimit,
      itemRestrictions: coupon.itemRestrictions as unknown as CouponItemRestrictions | null,
      freeItem: coupon.freeItem as unknown as CouponFreeItem | null,
      customerEligibility: coupon.customerEligibility as unknown as CouponCustomerEligibility | null,
      startsAt: coupon.startsAt ? coupon.startsAt.toISOString() : null,
      expiresAt: coupon.expiresAt ? coupon.expiresAt.toISOString() : null,
    });
  }

  // ─── Drafts (used by MCP tools, the magic composer, and the confirm endpoint) ──

  /**
   * Build a draft, validate it, and stash it in the cache. The draft is the
   * exact set of fields that will be written on confirm — the operator sees
   * this object before anything hits the DB.
   */
  async createDraft(organizationId: string, input: DraftInput): Promise<CouponDraft> {
    await this.validateDraft(organizationId, input);

    const code = this.normalizeCode(input.code) ?? this.generateCode();
    const draft: CouponDraft = {
      draftId: this.generateDraftId(),
      organizationId,
      updateOfCouponId: input.updateOfCouponId,
      code,
      description: input.description ?? null,
      discountType: input.discountType,
      discountValue: input.discountValue,
      minOrderInCents: input.minOrderInCents ?? null,
      maxUsages: input.maxUsages ?? null,
      perCustomerLimit: input.perCustomerLimit ?? null,
      itemRestrictions: input.itemRestrictions ?? null,
      freeItem: input.freeItem ?? null,
      customerEligibility: input.customerEligibility ?? null,
      startsAt: input.startsAt ?? null,
      expiresAt: input.expiresAt ?? null,
      summary: this.summarize(code, input),
      riskFlags: this.computeRiskFlags(input),
    };

    await this.cache.set(DRAFT_KEY_PREFIX + draft.draftId, draft, DRAFT_TTL_MS);
    return draft;
  }

  async getDraft(draftId: string, organizationId: string): Promise<CouponDraft | null> {
    const draft = await this.cache.get<CouponDraft>(DRAFT_KEY_PREFIX + draftId);
    if (!draft) return null;
    if (draft.organizationId !== organizationId) {
      throw new ForbiddenException('Draft does not belong to this organization');
    }
    return draft;
  }

  /**
   * Look up the cached draft, write it to the DB. Confirm payload only carries
   * the draftId — the operator can't tamper with the field values, and the
   * agent can't sneak edits in between preview and write.
   *
   * Code uniqueness collisions are retried with a short suffix (WELCOME → WELCOME-7K).
   */
  async confirmDraft(draftId: string, organizationId: string): Promise<Coupon> {
    const draft = await this.getDraft(draftId, organizationId);
    if (!draft) throw new NotFoundException('Draft not found or expired');

    if (draft.updateOfCouponId) {
      const existing = await this.prisma.coupon.findFirst({
        where: { id: draft.updateOfCouponId, organizationId },
      });
      if (!existing) throw new NotFoundException('Coupon being updated no longer exists');

      const updated = await this.prisma.coupon.update({
        where: { id: existing.id },
        data: this.draftToWriteData(draft, { includeCode: draft.code !== existing.code }),
      });
      await this.cache.del(DRAFT_KEY_PREFIX + draftId);
      await this.storefrontCache.invalidateOrg(organizationId);
      return updated;
    }

    let code = draft.code;
    for (let attempt = 0; attempt <= MAX_CODE_RETRIES; attempt++) {
      try {
        const created = await this.prisma.coupon.create({
          data: this.draftToWriteData({ ...draft, code }, { includeCode: true }),
        });
        await this.cache.del(DRAFT_KEY_PREFIX + draftId);
        await this.storefrontCache.invalidateOrg(organizationId);
        return created;
      } catch (e) {
        if (this.isUniqueViolation(e) && attempt < MAX_CODE_RETRIES) {
          code = `${draft.code}-${randomBytes(2).toString('hex').toUpperCase()}`;
          continue;
        }
        throw e;
      }
    }
    throw new BadRequestException('Could not allocate a unique coupon code; please re-prompt the agent');
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  private async validateDraft(organizationId: string, input: DraftInput): Promise<void> {
    if (input.discountType === 'PERCENTAGE') {
      if (!Number.isInteger(input.discountValue) || input.discountValue <= 0 || input.discountValue > 100) {
        throw new BadRequestException('PERCENTAGE discountValue must be an integer between 1 and 100');
      }
    } else if (input.discountType === 'FIXED_AMOUNT') {
      if (!Number.isInteger(input.discountValue) || input.discountValue <= 0) {
        throw new BadRequestException('FIXED_AMOUNT discountValue must be a positive integer (cents)');
      }
    } else if (input.discountType === 'BOGO') {
      if (!Number.isInteger(input.discountValue) || input.discountValue <= 0 || input.discountValue > 100) {
        throw new BadRequestException('BOGO discountValue must be an integer between 1 and 100 (% off the free item)');
      }
      if (!input.freeItem || !input.freeItem.menuItemId) {
        throw new BadRequestException('BOGO discount requires freeItem.menuItemId');
      }
      if (!Number.isInteger(input.freeItem.quantity) || input.freeItem.quantity <= 0) {
        throw new BadRequestException('freeItem.quantity must be a positive integer');
      }
    } else {
      throw new BadRequestException('discountType must be PERCENTAGE, FIXED_AMOUNT, or BOGO');
    }

    for (const [field, value] of [
      ['minOrderInCents', input.minOrderInCents],
      ['maxUsages', input.maxUsages],
      ['perCustomerLimit', input.perCustomerLimit],
    ] as const) {
      if (value != null && (!Number.isInteger(value) || value < 0)) {
        throw new BadRequestException(`${field} must be a non-negative integer`);
      }
    }

    for (const [field, value] of [
      ['startsAt', input.startsAt],
      ['expiresAt', input.expiresAt],
    ] as const) {
      if (value && Number.isNaN(Date.parse(value))) {
        throw new BadRequestException(`${field} must be a valid ISO-8601 date string`);
      }
    }

    const referencedItemIds = new Set<string>();
    if (input.itemRestrictions?.menuItemIds?.length) {
      for (const id of input.itemRestrictions.menuItemIds) referencedItemIds.add(id);
    }
    if (input.freeItem?.menuItemId) {
      referencedItemIds.add(input.freeItem.menuItemId);
    }
    if (referencedItemIds.size > 0) {
      const found = await this.prisma.menuItem.findMany({
        where: { id: { in: [...referencedItemIds] }, organizationId },
        select: { id: true },
      });
      if (found.length !== referencedItemIds.size) {
        const foundIds = new Set(found.map((m) => m.id));
        const missing = [...referencedItemIds].filter((id) => !foundIds.has(id));
        throw new BadRequestException(`Unknown menu item id(s): ${missing.join(', ')}`);
      }
    }

    if (input.itemRestrictions?.categoryIds?.length) {
      const cats = await this.prisma.menuCategory.findMany({
        where: {
          id: { in: input.itemRestrictions.categoryIds },
          restaurant: { organizationId },
        },
        select: { id: true },
      });
      if (cats.length !== input.itemRestrictions.categoryIds.length) {
        const foundIds = new Set(cats.map((c) => c.id));
        const missing = input.itemRestrictions.categoryIds.filter((id) => !foundIds.has(id));
        throw new BadRequestException(`Unknown menu category id(s): ${missing.join(', ')}`);
      }
    }

    if (input.itemRestrictions) {
      const empty =
        (!input.itemRestrictions.menuItemIds || input.itemRestrictions.menuItemIds.length === 0) &&
        (!input.itemRestrictions.categoryIds || input.itemRestrictions.categoryIds.length === 0);
      if (empty) {
        throw new BadRequestException('itemRestrictions must include at least one menuItemId or categoryId');
      }
    }

    if (input.customerEligibility) {
      const e = input.customerEligibility;
      for (const [field, value] of [
        ['minLifetimeOrders', e.minLifetimeOrders],
        ['minLoyaltyPoints', e.minLoyaltyPoints],
      ] as const) {
        if (value != null && (!Number.isInteger(value) || value < 0)) {
          throw new BadRequestException(`customerEligibility.${field} must be a non-negative integer`);
        }
      }
      if (e.firstOrderOnly && (e.minLifetimeOrders ?? 0) > 0) {
        throw new BadRequestException('customerEligibility cannot set both firstOrderOnly and minLifetimeOrders > 0');
      }
      const empty =
        !e.requireMember &&
        !e.firstOrderOnly &&
        e.minLifetimeOrders == null &&
        e.minLoyaltyPoints == null &&
        !e.hasReviewed;
      if (empty) {
        throw new BadRequestException('customerEligibility must include at least one gate');
      }
    }
  }

  private normalizeCode(code: string | undefined): string | null {
    if (!code) return null;
    const trimmed = code.trim().toUpperCase();
    if (!trimmed) return null;
    if (!/^[A-Z0-9_-]{3,32}$/.test(trimmed)) {
      throw new BadRequestException('Coupon code must be 3-32 chars, A-Z 0-9 _ - only');
    }
    return trimmed;
  }

  private generateCode(): string {
    return 'PROMO-' + randomBytes(3).toString('hex').toUpperCase();
  }

  private generateDraftId(): string {
    return randomBytes(12).toString('hex');
  }

  private draftToWriteData(
    draft: CouponDraft,
    opts: { includeCode: boolean },
  ): Prisma.CouponUncheckedUpdateInput & Prisma.CouponUncheckedCreateInput {
    return {
      organizationId: draft.organizationId,
      ...(opts.includeCode ? { code: draft.code } : {}),
      description: draft.description,
      discountType: draft.discountType,
      discountValue: draft.discountValue,
      minOrderInCents: draft.minOrderInCents,
      maxUsages: draft.maxUsages,
      perCustomerLimit: draft.perCustomerLimit,
      itemRestrictions: (draft.itemRestrictions as unknown as Prisma.InputJsonValue) ?? undefined,
      freeItem: (draft.freeItem as unknown as Prisma.InputJsonValue) ?? undefined,
      customerEligibility: (draft.customerEligibility as unknown as Prisma.InputJsonValue) ?? undefined,
      startsAt: draft.startsAt ? new Date(draft.startsAt) : null,
      expiresAt: draft.expiresAt ? new Date(draft.expiresAt) : null,
      isActive: true,
    } as Prisma.CouponUncheckedCreateInput;
  }

  private summarize(code: string, input: DraftInput): string {
    const parts: string[] = [];
    parts.push(`Code: ${code}`);
    if (input.discountType === 'PERCENTAGE') {
      parts.push(`${input.discountValue}% off`);
    } else if (input.discountType === 'FIXED_AMOUNT') {
      parts.push(`$${(input.discountValue / 100).toFixed(2)} off`);
    } else if (input.discountType === 'BOGO') {
      const qty = input.freeItem?.quantity ?? 1;
      parts.push(
        input.discountValue === 100 ? `${qty} free` : `${input.discountValue}% off ${qty} item${qty > 1 ? 's' : ''}`,
      );
    }
    if (input.itemRestrictions) {
      const items = input.itemRestrictions.menuItemIds?.length ?? 0;
      const cats = input.itemRestrictions.categoryIds?.length ?? 0;
      if (items || cats) parts.push(`on ${items + cats} restricted item${items + cats > 1 ? 's' : ''}`);
    }
    if (input.minOrderInCents) parts.push(`min order $${(input.minOrderInCents / 100).toFixed(2)}`);
    if (input.maxUsages) parts.push(`max ${input.maxUsages} uses`);
    if (input.perCustomerLimit) parts.push(`${input.perCustomerLimit} per customer`);
    if (input.customerEligibility) {
      const e = input.customerEligibility;
      if (e.firstOrderOnly) parts.push('first-order only');
      else if (e.requireMember) parts.push('members only');
      if (e.minLifetimeOrders) parts.push(`${e.minLifetimeOrders}+ prior orders`);
      if (e.minLoyaltyPoints) parts.push(`${e.minLoyaltyPoints}+ loyalty points`);
      if (e.hasReviewed) parts.push('customers who left a review');
    }
    if (input.expiresAt) parts.push(`expires ${input.expiresAt.slice(0, 10)}`);
    return parts.join(' • ');
  }

  /**
   * Surface high-impact configurations on the confirm card. Server-computed
   * (the LLM cannot suppress these) and never blocking — per the no-hard-caps
   * rule, the operator's explicit Confirm click is the gate.
   */
  private computeRiskFlags(input: DraftInput): string[] {
    const flags: string[] = [];

    const isFullDiscount =
      (input.discountType === 'PERCENTAGE' && input.discountValue === 100) ||
      (input.discountType === 'BOGO' && input.discountValue === 100);
    if (isFullDiscount) flags.push('FULL_DISCOUNT');

    if (input.discountType === 'PERCENTAGE' && input.discountValue >= 50 && !isFullDiscount) {
      flags.push('AGGRESSIVE_DISCOUNT');
    }

    const hasExpiry = !!input.expiresAt && !Number.isNaN(Date.parse(input.expiresAt));
    if (!hasExpiry) {
      flags.push('NO_EXPIRY');
    } else {
      const oneYearFromNow = Date.now() + 365 * 24 * 60 * 60 * 1000;
      if (Date.parse(input.expiresAt!) > oneYearFromNow) flags.push('NO_EXPIRY');
    }

    if (input.maxUsages == null) flags.push('UNLIMITED_USES');

    const hasMinOrder = (input.minOrderInCents ?? 0) > 0;
    const hasItemScope = !!input.itemRestrictions?.menuItemIds?.length || !!input.itemRestrictions?.categoryIds?.length;
    if (
      !hasMinOrder &&
      !hasItemScope &&
      (isFullDiscount || (input.discountType === 'PERCENTAGE' && input.discountValue >= 50))
    ) {
      flags.push('BROAD_SCOPE');
    }

    return flags;
  }

  private isUniqueViolation(e: unknown): boolean {
    return typeof e === 'object' && e !== null && 'code' in e && (e as { code: string }).code === 'P2002';
  }
}

/**
 * Live = currently usable. Used by storefront render filter and the
 * carousel-cleanup sweep job. Pure function, no DI.
 */
export function isCouponLive(
  coupon: { isActive: boolean; startsAt: Date | null; expiresAt: Date | null },
  now: Date = new Date(),
): boolean {
  if (!coupon.isActive) return false;
  if (coupon.startsAt && coupon.startsAt > now) return false;
  if (coupon.expiresAt && coupon.expiresAt <= now) return false;
  return true;
}
