import { DiscountType } from '../generated/prisma/client';

/** Human phrase for a review-reward coupon, used in the receipt CTA. */
export function formatRewardLabel(coupon: { discountType: DiscountType | string; discountValue: number }): string {
  switch (coupon.discountType) {
    case 'PERCENTAGE':
      // discountValue is whole percent (validated 1–100), not basis points.
      return `${coupon.discountValue}% off your next order`;
    case 'FIXED_AMOUNT': {
      const dollars = coupon.discountValue / 100;
      const formatted = Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
      return `$${formatted} off your next order`;
    }
    case 'BOGO':
      return 'a free item on your next order';
    default:
      return 'a reward on your next order';
  }
}
