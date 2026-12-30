import { computeTaxInCents, taxRateForRestaurant } from './canadian-tax';

/** Split an amount over lines by their size. The parts always add up to the amount. */
export function splitInProportion(amount: number, weights: number[]): number[] {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (total === 0) return weights.map(() => 0);
  let weightSoFar = 0;
  let given = 0;
  return weights.map((weight) => {
    weightSoFar += weight;
    const part = Math.floor((amount * weightSoFar) / total) - given;
    given += part;
    return part;
  });
}

/** Dishes from a POS menu have the POS's own rate. Everything else has the restaurant's rate. */
export function taxRateForDish(
  restaurant: { province: string; collectsTax: boolean; posEnabled: boolean },
  dish: { externalId: string | null; taxRatePercent: number },
): number {
  return restaurant.posEnabled && dish.externalId ? dish.taxRatePercent : taxRateForRestaurant(restaurant);
}

/**
 * Tax per rate, worked out once for each rate after discounts. A discount on the
 * whole order is shared over the rates in proportion, lowest rate first.
 *
 * storefront-web/src/lib/tax.ts does the same for the cart. Keep them equal.
 */
export function computeOrderTaxes(
  lines: { totalInCents: number; discountInCents: number; taxRatePercent: number }[],
  orderDiscountInCents: number,
): { percent: number; taxable: number; amount: number }[] {
  const netByRate = new Map<number, number>();
  for (const line of lines) {
    if (line.totalInCents === 0) continue;
    const net = line.totalInCents - line.discountInCents;
    netByRate.set(line.taxRatePercent, (netByRate.get(line.taxRatePercent) ?? 0) + net);
  }
  const rates = [...netByRate].sort(([a], [b]) => a - b);
  const discounts = splitInProportion(
    orderDiscountInCents,
    rates.map(([, net]) => net),
  );
  return rates.map(([percent, net], i) => {
    const taxable = net - discounts[i];
    return { percent, taxable, amount: computeTaxInCents(taxable, percent) };
  });
}
