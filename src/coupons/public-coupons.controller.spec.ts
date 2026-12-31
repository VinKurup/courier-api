import { PublicCouponsController } from './public-coupons.controller';

describe('PublicCouponsController.validate', () => {
  const validate = (customerEligibility: object | null) => {
    const controller = new PublicCouponsController(
      { restaurant: { findUnique: vi.fn().mockResolvedValue({ organizationId: 'org_1' }) } } as any,
      {
        quote: vi.fn().mockResolvedValue({
          coupon: { code: 'TEST', discountType: 'PERCENTAGE', discountValue: 10, customerEligibility },
          discountInCents: 100,
          lineDiscountsInCents: [0],
        }),
      } as any,
    );
    return controller.validate({ restaurantId: 'r1', code: 'TEST', items: [], subtotalInCents: 1000 } as any);
  };

  it.each([{ requireMember: true }, { minLifetimeOrders: 5 }, { minLoyaltyPoints: 100 }, { hasReviewed: true }])(
    'says %o needs sign-in',
    async (eligibility) => {
      await expect(validate(eligibility)).resolves.toMatchObject({ requiresSignIn: true });
    },
  );

  it.each([null, {}, { firstOrderOnly: true }, { requireMember: false }])(
    'lets guests use %o',
    async (eligibility) => {
      await expect(validate(eligibility)).resolves.toMatchObject({ requiresSignIn: false });
    },
  );
});
