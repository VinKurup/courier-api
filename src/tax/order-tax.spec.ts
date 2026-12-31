import { computeTaxInCents } from './canadian-tax';
import { computeOrderTaxes, type DishTax, splitInProportion, taxesForDish } from './order-tax';

const gst = { id: 'gst', name: 'GST', percent: 5 };
const pst = { id: 'pst', name: 'PST', percent: 7 };
const line = (totalInCents: number, taxes: DishTax[], discountInCents = 0) => ({
  totalInCents,
  taxes,
  discountInCents,
});
const taxable = (...args: Parameters<typeof computeOrderTaxes>) =>
  Object.fromEntries(computeOrderTaxes(...args).map((t) => [t.taxRateId, t.taxable]));

describe('computeOrderTaxes', () => {
  it('works out each tax by itself, on all dishes that have it', () => {
    expect(computeOrderTaxes([line(1500, [gst, pst]), line(600, [gst]), line(400, [])], 0)).toEqual([
      { taxRateId: 'gst', name: 'GST', percent: 5, taxable: 2100, amount: 105 },
      { taxRateId: 'pst', name: 'PST', percent: 7, taxable: 1500, amount: 105 },
    ]);
  });

  it('rounds once for each tax, not for each line', () => {
    // 3 × 5% of $0.10 = 1.5 cents. Rounded per line it would be 3.
    expect(computeOrderTaxes([line(10, [gst]), line(10, [gst]), line(10, [gst])], 0)[0].amount).toBe(2);
  });

  it('keeps two taxes with the same percent apart', () => {
    const other = { ...gst, id: 'other' };
    expect(taxable([line(100, [gst]), line(200, [other])], 0)).toEqual({ gst: 100, other: 200 });
  });

  it('shares an order discount with untaxed dishes too, as in the example agreed with xongpos', () => {
    expect(taxable([line(2000, []), line(1000, [gst])], 500)).toEqual({ gst: 1000 - 167 });
  });

  it('shares between groups with exactly the same taxes, not between lines or taxes', () => {
    // Groups: 100 with both taxes (listed either way round) and 100 with GST, so 1 cent is left on a tie.
    const both = [line(50, [gst, pst]), line(50, [pst, gst])];
    expect(taxable([...both, line(100, [gst])], 5)).toEqual({ gst: 195, pst: 97 });
    expect(taxable([line(100, [gst]), ...both], 5)).toEqual({ gst: 195, pst: 98 });
  });

  it('takes a dish discount off its own taxes first', () => {
    expect(taxable([line(1000, [pst], 500), line(1000, [gst])], 0)).toEqual({ pst: 500, gst: 1000 });
  });
});

describe('splitInProportion', () => {
  it('gives the cents left over to the parts that lost the most, the first one if equal', () => {
    expect(splitInProportion(500, [1000, 2000])).toEqual([167, 333]);
    expect(splitInProportion(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(splitInProportion(2, [5, 0, 1])).toEqual([2, 0, 0]);
    expect(splitInProportion(0, [1, 2])).toEqual([0, 0]);
    expect(splitInProportion(5, [0, 0])).toEqual([0, 0]);
  });
});

it("uses the POS's taxes on POS dishes, and the restaurant's rate on everything else", () => {
  const restaurant = { province: 'QC', collectsTax: true, posEnabled: true };
  const dish = { externalId: 'xp-1', taxes: [gst, pst] };
  const own = [{ id: null, name: 'Tax', percent: 14.975 }];
  expect(taxesForDish(restaurant, dish)).toEqual([gst, pst]);
  expect(taxesForDish(restaurant, { ...dish, taxes: [] })).toEqual([]);
  expect(taxesForDish(restaurant, { ...dish, externalId: null })).toEqual(own);
  expect(taxesForDish({ ...restaurant, posEnabled: false }, dish)).toEqual(own);
  expect(taxesForDish({ ...restaurant, posEnabled: false, collectsTax: false }, dish)).toEqual([]);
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
