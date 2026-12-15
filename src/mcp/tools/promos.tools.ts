import { type McpToolKit, json, err } from './tool-kit';

/** Coerce loosely-typed tool args into the coupon item-restrictions shape. Empty/invalid → null. */
function parseItemRestrictions(raw: unknown): { menuItemIds?: string[]; categoryIds?: string[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const menuItemIds = Array.isArray(obj.menu_item_ids)
    ? obj.menu_item_ids.filter((x): x is string => typeof x === 'string')
    : undefined;
  const categoryIds = Array.isArray(obj.category_ids)
    ? obj.category_ids.filter((x): x is string => typeof x === 'string')
    : undefined;
  if (!menuItemIds?.length && !categoryIds?.length) return null;
  return { menuItemIds, categoryIds };
}

/** Coerce loosely-typed tool args into the BOGO freeItem shape. */
function parseFreeItem(raw: unknown): { menuItemId: string; quantity: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.menu_item_id !== 'string' || !obj.menu_item_id) return null;
  const quantity = typeof obj.quantity === 'number' && obj.quantity > 0 ? Math.floor(obj.quantity) : 1;
  return { menuItemId: obj.menu_item_id, quantity };
}

/** Coerce loosely-typed tool args into the customer_eligibility shape. */
function parseCustomerEligibility(raw: unknown): {
  requireMember?: boolean;
  firstOrderOnly?: boolean;
  minLifetimeOrders?: number;
  minLoyaltyPoints?: number;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const result: {
    requireMember?: boolean;
    firstOrderOnly?: boolean;
    minLifetimeOrders?: number;
    minLoyaltyPoints?: number;
  } = {};
  if (obj.require_member === true) result.requireMember = true;
  if (obj.first_order_only === true) result.firstOrderOnly = true;
  if (typeof obj.min_lifetime_orders === 'number' && obj.min_lifetime_orders > 0) {
    result.minLifetimeOrders = Math.floor(obj.min_lifetime_orders);
  }
  if (typeof obj.min_loyalty_points === 'number' && obj.min_loyalty_points > 0) {
    result.minLoyaltyPoints = Math.floor(obj.min_loyalty_points);
  }
  if (Object.keys(result).length === 0) return null;
  return result;
}

export function registerPromoTools(kit: McpToolKit): void {
  kit.register(
    'GetLoyaltyProgram',
    "Read this restaurant's loyalty program and its catalog of redeemable rewards. Use this BEFORE composing any loyalty tile, slide, or CTA so you advertise only what's real. Returns { isActive, earnMode, earnRatePointsPerDollar, earnPointsPerOrder, rewards: [{ id, name, pointCost, menuItemName, menuItemStatus }] }. If isActive is false (or there is no program), do NOT promote loyalty — tell the operator it's off and offer to help turn it on. Never invent a reward or point cost the catalog doesn't list.",
    { type: 'object' as const, properties: {} },
    async (_args, ctx) => {
      const program = await kit.prisma.loyaltyProgram.findUnique({
        where: { organizationId: ctx.organization.id },
        select: {
          isActive: true,
          earnMode: true,
          earnRatePointsPerDollar: true,
          earnPointsPerOrder: true,
          rewards: {
            where: { isActive: true },
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
            select: {
              id: true,
              name: true,
              pointCost: true,
              menuItem: { select: { name: true, status: true } },
            },
          },
        },
      });
      if (!program) return json({ isActive: false, rewards: [] });
      return json({
        isActive: program.isActive,
        earnMode: program.earnMode,
        earnRatePointsPerDollar: program.earnRatePointsPerDollar,
        earnPointsPerOrder: program.earnPointsPerOrder,
        rewards: program.rewards.map((r) => ({
          id: r.id,
          name: r.name,
          pointCost: r.pointCost,
          menuItemName: r.menuItem?.name ?? null,
          menuItemStatus: r.menuItem?.status ?? null,
        })),
      });
    },
  );

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  COUPONS / PROMOS — Drafts (agent never writes directly)
  //  CreateCouponDraft / UpdateCouponDraft stage a draft in the cache; the
  //  operator confirms in the dashboard, which calls POST /v1/coupons/confirm.
  //  The agent's tool call returns a draft preview, never a written record.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'ListCoupons',
    'List existing coupons/promos for this organization. Returns active and inactive coupons with discount type, code, usage count, and expiry.',
    {
      type: 'object' as const,
      properties: {},
    },
    async (_args, ctx) => {
      const coupons = await kit.couponsService.list(ctx.organization.id);
      return json(coupons);
    },
  );

  kit.register(
    'CreateCouponDraft',
    'Stage a NEW coupon as a draft. Does NOT create the coupon — it returns a draft object the operator must confirm in the dashboard. Always tell the user the draft is staged and they need to click Confirm. Codes are auto-uppercased and must match /^[A-Z0-9_-]{3,32}$/. If the user did not specify a code, omit it and one will be generated. Use BOGO with free_item for "buy X get Y free" promos. Use item_restrictions to scope the discount to specific menu items or categories.',
    {
      type: 'object' as const,
      properties: {
        code: {
          type: 'string',
          description: 'Customer-facing code, e.g. WELCOME20. Optional — auto-generated if omitted.',
        },
        description: {
          type: 'string',
          description: 'Internal note about what this promo is for (not shown to customers).',
        },
        discount_type: {
          type: 'string',
          enum: ['PERCENTAGE', 'FIXED_AMOUNT', 'BOGO'],
          description:
            'PERCENTAGE = % off subtotal. FIXED_AMOUNT = flat dollars off (in cents). BOGO = buy-X-get-Y; pair with free_item.',
        },
        discount_value: {
          type: 'number',
          description:
            'For PERCENTAGE: integer 1-100 (20 = 20% off). For FIXED_AMOUNT: cents (1000 = $10.00). For BOGO: integer 1-100 (% off the free item; use 100 for "free").',
        },
        min_order_in_cents: {
          type: 'number',
          description: 'Minimum subtotal in cents required to redeem. Optional.',
        },
        max_usages: {
          type: 'number',
          description: 'Total redemptions allowed before the coupon stops working. Optional (null = unlimited).',
        },
        per_customer_limit: {
          type: 'number',
          description:
            'How many times a single customer may redeem. Omit for unlimited per customer. Set only when the operator explicitly says so (e.g. "one per customer", "first-time only"). For audience gating use customer_eligibility instead.',
        },
        item_restrictions: {
          type: 'object',
          description:
            'Restricts which items the discount applies to. Omit for whole-order discounts. menuItemIds and categoryIds must be valid IDs from this org.',
          properties: {
            menu_item_ids: { type: 'array', items: { type: 'string' } },
            category_ids: { type: 'array', items: { type: 'string' } },
          },
        },
        free_item: {
          type: 'object',
          description: 'For BOGO only — identifies the discounted item. Required when discount_type is BOGO.',
          properties: {
            menu_item_id: { type: 'string' },
            quantity: { type: 'number', description: 'How many of this item are discounted. Default 1.' },
          },
          required: ['menu_item_id'],
        },
        customer_eligibility: {
          type: 'object',
          description:
            'Gates WHO can redeem. Use for "members only", "new customer", "for our regulars", "loyalty members 100+ points". Omit when there is no audience gating. Checked at checkout when the customer is identified. All sub-fields are AND-ed.',
          properties: {
            require_member: {
              type: 'boolean',
              description: 'Customer must have prior order history (totalOrders >= 1). Use for "members only".',
            },
            first_order_only: {
              type: 'boolean',
              description: 'Only redeemable on the customer\'s first order. Use for "new customer", "welcome".',
            },
            min_lifetime_orders: {
              type: 'number',
              description: 'Customer must have placed at least N prior orders. Integer >= 1.',
            },
            min_loyalty_points: {
              type: 'number',
              description: 'Customer must have at least N loyalty points. Integer >= 1.',
            },
          },
        },
        starts_at: {
          type: 'string',
          description: 'ISO-8601 datetime when the promo becomes redeemable. Optional (default: immediately).',
        },
        expires_at: {
          type: 'string',
          description: 'ISO-8601 datetime when the promo stops working. Encourage the user to set one.',
        },
      },
      required: ['discount_type', 'discount_value'],
    },
    async (args, ctx) => {
      const draft = await kit.couponsService.createDraft(ctx.organization.id, {
        code: args.code as string | undefined,
        description: args.description as string | undefined,
        discountType: args.discount_type as 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO',
        discountValue: Number(args.discount_value),
        minOrderInCents: args.min_order_in_cents != null ? Number(args.min_order_in_cents) : undefined,
        maxUsages: args.max_usages != null ? Number(args.max_usages) : undefined,
        perCustomerLimit: args.per_customer_limit != null ? Number(args.per_customer_limit) : undefined,
        itemRestrictions: parseItemRestrictions(args.item_restrictions),
        freeItem: parseFreeItem(args.free_item),
        customerEligibility: parseCustomerEligibility(args.customer_eligibility),
        startsAt: (args.starts_at as string | undefined) ?? undefined,
        expiresAt: (args.expires_at as string | undefined) ?? undefined,
      });
      return json(draft);
    },
  );

  kit.register(
    'UpdateCouponDraft',
    'Stage an UPDATE to an existing coupon as a draft. Does NOT modify the coupon — it returns a draft the operator must confirm. Use when the user asks to tweak an existing promo ("change WELCOME20 to expire end of June"). Pass coupon_id of the existing record. Only fields you provide are changed; other fields keep their existing values.',
    {
      type: 'object' as const,
      properties: {
        coupon_id: { type: 'string', description: 'ID of the existing coupon to update' },
        code: { type: 'string', description: 'New code, optional. Same format rules as CreateCouponDraft.' },
        description: { type: 'string' },
        discount_type: { type: 'string', enum: ['PERCENTAGE', 'FIXED_AMOUNT', 'BOGO'] },
        discount_value: { type: 'number' },
        min_order_in_cents: { type: 'number' },
        max_usages: { type: 'number' },
        per_customer_limit: { type: 'number' },
        item_restrictions: {
          type: 'object',
          properties: {
            menu_item_ids: { type: 'array', items: { type: 'string' } },
            category_ids: { type: 'array', items: { type: 'string' } },
          },
        },
        free_item: {
          type: 'object',
          properties: {
            menu_item_id: { type: 'string' },
            quantity: { type: 'number' },
          },
          required: ['menu_item_id'],
        },
        customer_eligibility: {
          type: 'object',
          description:
            'Replaces the existing eligibility gating. Pass null/empty to clear. Same shape as CreateCouponDraft.customer_eligibility.',
          properties: {
            require_member: { type: 'boolean' },
            first_order_only: { type: 'boolean' },
            min_lifetime_orders: { type: 'number' },
            min_loyalty_points: { type: 'number' },
          },
        },
        starts_at: { type: 'string' },
        expires_at: { type: 'string' },
      },
      required: ['coupon_id'],
    },
    async (args, ctx) => {
      const couponId = args.coupon_id as string;
      const existing = await kit.prisma.coupon.findFirst({
        where: { id: couponId, organizationId: ctx.organization.id },
      });
      if (!existing) return err('Coupon not found');

      const newRestrictions =
        args.item_restrictions !== undefined
          ? parseItemRestrictions(args.item_restrictions)
          : (existing.itemRestrictions as { menuItemIds?: string[]; categoryIds?: string[] } | null);
      const newFreeItem =
        args.free_item !== undefined
          ? parseFreeItem(args.free_item)
          : (existing.freeItem as { menuItemId: string; quantity: number } | null);
      const newEligibility =
        args.customer_eligibility !== undefined
          ? parseCustomerEligibility(args.customer_eligibility)
          : (existing.customerEligibility as {
              requireMember?: boolean;
              firstOrderOnly?: boolean;
              minLifetimeOrders?: number;
              minLoyaltyPoints?: number;
            } | null);

      const draft = await kit.couponsService.createDraft(ctx.organization.id, {
        updateOfCouponId: existing.id,
        code: (args.code as string | undefined) ?? existing.code,
        description: (args.description as string | undefined) ?? existing.description ?? undefined,
        discountType: (args.discount_type as 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO') ?? existing.discountType,
        discountValue: args.discount_value != null ? Number(args.discount_value) : existing.discountValue,
        minOrderInCents: args.min_order_in_cents != null ? Number(args.min_order_in_cents) : existing.minOrderInCents,
        maxUsages: args.max_usages != null ? Number(args.max_usages) : existing.maxUsages,
        perCustomerLimit: args.per_customer_limit != null ? Number(args.per_customer_limit) : existing.perCustomerLimit,
        itemRestrictions: newRestrictions,
        freeItem: newFreeItem,
        customerEligibility: newEligibility,
        startsAt: (args.starts_at as string | undefined) ?? existing.startsAt?.toISOString() ?? undefined,
        expiresAt: (args.expires_at as string | undefined) ?? existing.expiresAt?.toISOString() ?? undefined,
      });
      return json(draft);
    },
  );
}
