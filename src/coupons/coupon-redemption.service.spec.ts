import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { CouponRedemptionService } from './coupon-redemption.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

function makePrismaMock() {
  return {
    coupon: { findUnique: vi.fn() },
    couponUsage: { count: vi.fn().mockResolvedValue(0), create: vi.fn() },
    customer: {
      findUnique: vi.fn().mockResolvedValue({ totalOrders: 0, loyaltyPoints: 0 }),
    },
    menuItem: { findMany: vi.fn().mockResolvedValue([]) },
    review: { count: vi.fn() },
  };
}

function couponDefaults(overrides: Record<string, unknown>) {
  return {
    id: 'cpn_1',
    organizationId: 'org_1',
    code: 'TEST',
    description: null,
    discountType: 'PERCENTAGE',
    discountValue: 10,
    minOrderInCents: null,
    maxUsages: null,
    usageCount: 0,
    perCustomerLimit: null,
    itemRestrictions: null,
    freeItem: null,
    customerEligibility: null,
    startsAt: null,
    expiresAt: null,
    isActive: true,
    createdAt: new Date(),
    ...overrides,
  };
}

describe('CouponRedemptionService', () => {
  let service: CouponRedemptionService;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [CouponRedemptionService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = moduleRef.get(CouponRedemptionService);
  });

  describe('quote — basic math', () => {
    it('PERCENTAGE applies discountValue% of subtotal', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ discountType: 'PERCENTAGE', discountValue: 20 }));
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [{ menuItemId: 'm1', quantity: 2, unitPriceInCents: 1000 }],
        subtotalInCents: 2000,
      });
      expect(discountInCents).toBe(400); // 20% of 2000
    });

    it('PERCENTAGE includes extras for every unit', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ discountType: 'PERCENTAGE', discountValue: 10 }));
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [
          { menuItemId: 'm1', quantity: 2, unitPriceInCents: 1200, modifiers: [{ priceInCents: 100, quantity: 1 }] },
        ],
        subtotalInCents: 2600,
      });
      expect(discountInCents).toBe(260);
    });

    it('BOGO does not discount extras', async () => {
      prisma.coupon.findUnique.mockResolvedValue(
        couponDefaults({ discountType: 'BOGO', discountValue: 100, freeItem: { menuItemId: 'm1', quantity: 1 } }),
      );
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [
          { menuItemId: 'm1', quantity: 2, unitPriceInCents: 1200, modifiers: [{ priceInCents: 100, quantity: 1 }] },
        ],
        subtotalInCents: 2600,
      });
      expect(discountInCents).toBe(1200);
    });

    it('splits a restricted discount over its lines without losing a cent', async () => {
      prisma.coupon.findUnique.mockResolvedValue(
        couponDefaults({
          discountType: 'FIXED_AMOUNT',
          discountValue: 100,
          itemRestrictions: { menuItemIds: ['a', 'b', 'c'] },
        }),
      );
      const line = (menuItemId: string) => ({ menuItemId, quantity: 1, unitPriceInCents: 500 });
      const quote = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [line('a'), line('other'), line('b'), line('c')],
        subtotalInCents: 2000,
      });
      expect(quote.lineDiscountsInCents).toEqual([34, 0, 33, 33]);
    });

    it('puts a BOGO discount on its line and a cart-wide discount on none', async () => {
      const args = {
        organizationId: 'org_1',
        code: 'TEST',
        items: [
          { menuItemId: 'a', quantity: 1, unitPriceInCents: 500 },
          { menuItemId: 'm1', quantity: 2, unitPriceInCents: 1000 },
        ],
        subtotalInCents: 2500,
      };
      prisma.coupon.findUnique.mockResolvedValue(
        couponDefaults({ discountType: 'BOGO', discountValue: 100, freeItem: { menuItemId: 'm1', quantity: 1 } }),
      );
      expect((await service.quote(args)).lineDiscountsInCents).toEqual([0, 1000]);
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({}));
      expect((await service.quote(args)).lineDiscountsInCents).toEqual([0, 0]);
    });

    it('FIXED_AMOUNT applies the value, capped at subtotal', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ discountType: 'FIXED_AMOUNT', discountValue: 500 }));
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 300 }],
        subtotalInCents: 300,
      });
      expect(discountInCents).toBe(300); // capped
    });

    it('BOGO discounts the qualifying item by discountValue%', async () => {
      prisma.coupon.findUnique.mockResolvedValue(
        couponDefaults({
          discountType: 'BOGO',
          discountValue: 100, // 100% off = free
          freeItem: { menuItemId: 'm1', quantity: 1 },
        }),
      );
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [{ menuItemId: 'm1', quantity: 2, unitPriceInCents: 800 }],
        subtotalInCents: 1600,
      });
      expect(discountInCents).toBe(800); // 1 free item @ 800
    });
  });

  describe('quote — restrictions & guards', () => {
    it('rejects inactive coupon', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ isActive: false }));
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects expired coupon', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ expiresAt: new Date(Date.now() - 1000) }));
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('enforces minOrderInCents', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ minOrderInCents: 5000 }));
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
        }),
      ).rejects.toThrow(/at least/);
    });

    it('enforces maxUsages', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ maxUsages: 10, usageCount: 10 }));
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
        }),
      ).rejects.toThrow(/usage limit/);
    });

    it('enforces perCustomerLimit when customerId provided', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ perCustomerLimit: 1 }));
      prisma.couponUsage.count.mockResolvedValue(1);
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
          customerId: 'cust_1',
        }),
      ).rejects.toThrow(/per-customer/);
      // Uses released by a cancelled order don't count.
      expect(prisma.couponUsage.count).toHaveBeenCalledWith({
        where: { couponId: 'cpn_1', customerId: 'cust_1', releasedAt: null },
      });
    });

    it('PERCENTAGE with itemRestrictions discounts only eligible items', async () => {
      prisma.coupon.findUnique.mockResolvedValue(
        couponDefaults({
          discountType: 'PERCENTAGE',
          discountValue: 50,
          itemRestrictions: { menuItemIds: ['m1'] },
        }),
      );
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [
          { menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 },
          { menuItemId: 'm2', quantity: 1, unitPriceInCents: 1000 },
        ],
        subtotalInCents: 2000,
      });
      expect(discountInCents).toBe(500); // 50% of 1000 (m1 only)
    });

    it('BOGO without the qualifying item rejects', async () => {
      prisma.coupon.findUnique.mockResolvedValue(
        couponDefaults({
          discountType: 'BOGO',
          discountValue: 100,
          freeItem: { menuItemId: 'm1', quantity: 1 },
        }),
      );
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm2', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
        }),
      ).rejects.toThrow(/qualifying item/);
    });

    it('customerEligibility is not enforced without customerId (preview path)', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ customerEligibility: { requireMember: true } }));
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
        subtotalInCents: 1000,
      });
      expect(discountInCents).toBe(100);
    });

    it('requireMember rejects a guest with no account', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ customerEligibility: { requireMember: true } }));
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 5, loyaltyPoints: 0, accountId: null });
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
          customerId: 'cust_1',
        }),
      ).rejects.toThrow(/members/);
    });

    it('requireMember accepts a signed-in member with zero orders', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ customerEligibility: { requireMember: true } }));
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 0, loyaltyPoints: 0, accountId: 'user_clerk_1' });
      const { discountInCents } = await service.quote({
        organizationId: 'org_1',
        code: 'TEST',
        items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
        subtotalInCents: 1000,
        customerId: 'cust_1',
        accountId: 'user_clerk_1',
      });
      expect(discountInCents).toBe(100);
    });

    it.each([{ requireMember: true }, { minLifetimeOrders: 1 }, { minLoyaltyPoints: 1 }, { hasReviewed: true }])(
      "refuses %o to a guest who typed a member's email",
      async (customerEligibility) => {
        prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ customerEligibility }));
        prisma.customer.findUnique.mockResolvedValue({ totalOrders: 9, loyaltyPoints: 900, accountId: 'acct_victim' });
        prisma.review.count.mockResolvedValue(1);
        for (const accountId of [undefined, 'acct_other']) {
          await expect(
            service.quote({
              organizationId: 'org_1',
              code: 'TEST',
              items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
              subtotalInCents: 1000,
              customerId: 'cust_1',
              accountId,
            }),
          ).rejects.toThrow(/sign in/i);
        }
      },
    );

    it('firstOrderOnly rejects returning customer', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ customerEligibility: { firstOrderOnly: true } }));
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 1, loyaltyPoints: 0 });
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
          customerId: 'cust_1',
        }),
      ).rejects.toThrow(/first-time/);
    });

    it('minLifetimeOrders enforces threshold', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ customerEligibility: { minLifetimeOrders: 5 } }));
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 3, loyaltyPoints: 0, accountId: 'acc_1' });
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
          customerId: 'cust_1',
          accountId: 'acc_1',
        }),
      ).rejects.toThrow(/5\+ prior orders/);
    });

    it('minLoyaltyPoints enforces threshold', async () => {
      prisma.coupon.findUnique.mockResolvedValue(couponDefaults({ customerEligibility: { minLoyaltyPoints: 100 } }));
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 10, loyaltyPoints: 50, accountId: 'acc_1' });
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm1', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
          customerId: 'cust_1',
          accountId: 'acc_1',
        }),
      ).rejects.toThrow(/100\+ loyalty points/);
    });

    it('PERCENTAGE with itemRestrictions but no eligible items in cart rejects', async () => {
      prisma.coupon.findUnique.mockResolvedValue(
        couponDefaults({
          discountType: 'PERCENTAGE',
          discountValue: 50,
          itemRestrictions: { menuItemIds: ['m1'] },
        }),
      );
      await expect(
        service.quote({
          organizationId: 'org_1',
          code: 'TEST',
          items: [{ menuItemId: 'm2', quantity: 1, unitPriceInCents: 1000 }],
          subtotalInCents: 1000,
        }),
      ).rejects.toThrow(/does not apply/);
    });
  });

  describe('hasReviewed gate', () => {
    const coupon = {
      id: 'c1',
      organizationId: 'org_1',
      customerEligibility: { hasReviewed: true },
    } as any;

    it('rejects when the customer has no reviews', async () => {
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 3, loyaltyPoints: 0, accountId: 'acc_1' });
      prisma.review.count.mockResolvedValue(0);

      await expect((service as any).checkCustomerEligibility(prisma, coupon, 'cust_1', 'acc_1')).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(prisma.review.count).toHaveBeenCalledWith({
        where: { customerId: 'cust_1', organizationId: 'org_1' },
      });
    });

    it('allows when the customer has at least one review', async () => {
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 3, loyaltyPoints: 0, accountId: 'acc_1' });
      prisma.review.count.mockResolvedValue(1);

      await expect(
        (service as any).checkCustomerEligibility(prisma, coupon, 'cust_1', 'acc_1'),
      ).resolves.toBeUndefined();
    });

    it('does not query reviews when the gate is unset', async () => {
      prisma.customer.findUnique.mockResolvedValue({ totalOrders: 3, loyaltyPoints: 0, accountId: 'acc_1' });

      await (service as any).checkCustomerEligibility(
        prisma,
        { ...coupon, customerEligibility: {} },
        'cust_1',
        'acc_1',
      );
      expect(prisma.review.count).not.toHaveBeenCalled();
    });
  });
});
