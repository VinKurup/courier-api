import type { Prisma } from 'src/generated/prisma/client';
import { computeTaxInCents, taxRateForRestaurant } from './canadian-tax';

/** `id` is the POS's own, or null for the restaurant's rate from our table. */
export type DishTax = { id: string | null; name: string; percent: number };

/**
 * Split an amount in proportion, in whole cents. Every part is rounded down, and
 * the cents left over go one each to the parts that lost the most, the first one
 * if equal. The parts always add up to the amount.
 */
export function splitInProportion(amount: number, weights: number[]): number[] {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (total === 0) return weights.map(() => 0);
  const parts = weights.map((w) => Math.floor((amount * w) / total));
  const lost = weights.map((w) => (amount * w) % total);
  const left = amount - parts.reduce((sum, p) => sum + p, 0);
  const byLoss = weights.map((_, i) => i).sort((a, b) => lost[b] - lost[a]);
  for (const i of byLoss.slice(0, left)) parts[i]++;
  return parts;
}

/** The restaurant's own rate, for everything that isn't from a POS menu. */
export function restaurantTaxes(restaurant: { province: string; collectsTax: boolean }): DishTax[] {
  const percent = taxRateForRestaurant(restaurant);
  return percent > 0 ? [{ id: null, name: 'Tax', percent }] : [];
}

/** Dishes from a POS menu have the POS's own taxes. Everything else has the restaurant's rate. */
export function taxesForDish(
  restaurant: { province: string; collectsTax: boolean; posEnabled: boolean },
  dish: { externalId: string | null; taxes: Prisma.JsonValue },
): DishTax[] {
  return restaurant.posEnabled && dish.externalId ? (dish.taxes as DishTax[]) : restaurantTaxes(restaurant);
}

/**
 * One entry for each tax, worked out once on everything that has it, after
 * discounts and never on top of another tax. A discount on the whole order is
 * shared between the groups of dishes that have exactly the same taxes.
 *
 * The POS does the same and has to get the same cents. So does the cart, in
 * storefront-web/src/lib/tax.ts. Keep them equal.
 */
export function computeOrderTaxes(
  lines: { totalInCents: number; discountInCents: number; taxes: DishTax[] }[],
  orderDiscountInCents: number,
): { taxRateId: string | null; name: string; percent: number; taxable: number; amount: number }[] {
  const groups = new Map<string, { taxes: DishTax[]; net: number }>();
  for (const { taxes, totalInCents, discountInCents } of lines) {
    const key = JSON.stringify(taxes.map((t) => t.id).sort());
    const group = groups.get(key) ?? { taxes, net: 0 };
    group.net += totalInCents - discountInCents;
    groups.set(key, group);
  }
  const discounts = splitInProportion(
    orderDiscountInCents,
    [...groups.values()].map((g) => g.net),
  );

  const byTax = new Map<string | null, { tax: DishTax; taxable: number }>();
  [...groups.values()].forEach(({ taxes, net }, i) => {
    for (const tax of taxes) {
      const entry = byTax.get(tax.id) ?? { tax, taxable: 0 };
      entry.taxable += net - discounts[i];
      byTax.set(tax.id, entry);
    }
  });
  return [...byTax.values()].map(({ tax, taxable }) => ({
    taxRateId: tax.id,
    name: tax.name,
    percent: tax.percent,
    taxable,
    amount: computeTaxInCents(taxable, tax.percent),
  }));
}
