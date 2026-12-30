import { computeTaxInCents } from './canadian-tax';
import { computeOrderTaxes } from './order-tax';

const line = (totalInCents: number, taxRatePercent: number, discountInCents = 0) => ({
  totalInCents,
  taxRatePercent,
  discountInCents,
});

describe('computeOrderTaxes', () => {
  it('rounds once for each rate, not for each line', () => {
    // 3 × 5% of $0.10 = 1.5 cents. Rounded per line it would be 3.
    expect(computeOrderTaxes([line(10, 5), line(10, 5), line(10, 5)], 0)).toEqual([
      { percent: 5, taxable: 30, amount: 2 },
    ]);
  });

  it('takes a dish discount off its own rate and shares an order discount, to the cent', () => {
    expect(computeOrderTaxes([line(1000, 15, 500), line(1000, 5)], 0).map((t) => t.taxable)).toEqual([1000, 500]);
    const shared = computeOrderTaxes([line(1000, 15), line(2000, 5)], 100);
    expect(shared.map((t) => t.taxable)).toEqual([1934, 966]);
  });

  it('ignores free lines and does not depend on the order of the lines', () => {
    const lines = [line(333, 15), line(334, 5), line(0, 12)];
    expect(computeOrderTaxes(lines, 101)).toEqual(computeOrderTaxes([...lines].reverse(), 101));
    expect(computeOrderTaxes(lines, 101)).toHaveLength(2);
  });
});

it('rounds exactly half a cent up at any rate', () => {
  for (const [subtotal, rate, tax] of [
    [10, 5, 1],
    [1250, 8.2, 103],
    [20, 14.975, 3],
    [100, 1.15 * 10, 12],
  ]) {
    expect(computeTaxInCents(subtotal, rate)).toBe(tax);
  }
});
