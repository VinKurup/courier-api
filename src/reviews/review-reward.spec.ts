import { formatRewardLabel } from './review-reward';

describe('formatRewardLabel', () => {
  it('formats a percentage discount', () => {
    expect(formatRewardLabel({ discountType: 'PERCENTAGE', discountValue: 10 })).toBe('10% off your next order');
  });

  it('formats a fixed-amount discount', () => {
    expect(formatRewardLabel({ discountType: 'FIXED_AMOUNT', discountValue: 500 })).toBe('$5 off your next order');
  });

  it('formats BOGO', () => {
    expect(formatRewardLabel({ discountType: 'BOGO', discountValue: 0 })).toBe('a free item on your next order');
  });
});
