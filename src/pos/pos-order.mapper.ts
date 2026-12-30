import { Prisma } from 'src/generated/prisma/client';
import { lineUnitPriceInCents } from 'src/dispatch/price-order-items';
import { taxRateForRestaurant } from 'src/tax/canadian-tax';
import { computeOrderTaxes } from 'src/tax/order-tax';

export const posOrderInclude = {
  restaurant: { select: { province: true, collectsTax: true } },
  items: {
    include: {
      menuItem: { select: { externalId: true, priceInCents: true } },
      modifiers: { include: { modifier: { select: { externalId: true } } } },
    },
    // Lines of one order share createdAt; the id keeps them in cart order.
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
  couponUsages: { include: { coupon: { select: { code: true, description: true } } } },
  loyaltyReward: { select: { menuItemId: true } },
} satisfies Prisma.OrderInclude;

type PosOrder = Prisma.OrderGetPayload<{ include: typeof posOrderInclude }>;

/** Order in the documented POS format: full prices, with every discount listed apart. */
export function toPosOrder(order: PosOrder) {
  // Orders from before the rate was stored on each line have one rate.
  const taxPercent = (item: { taxRatePercent: number | null }) =>
    item.taxRatePercent ?? taxRateForRestaurant(order.restaurant);
  const coupon = order.couponUsages[0]?.coupon;
  const couponDiscount = (lineId: string | null, amount: number) => ({
    lineId,
    amount,
    name: coupon?.description ?? null,
    code: coupon?.code ?? null,
  });

  // A redeemed reward is stored as a $0 line. The POS gets the full price and a discount for it.
  const rewardLine = order.items.find(
    (i) => order.loyaltyReward?.menuItemId && i.menuItemId === order.loyaltyReward.menuItemId && !i.unitPriceInCents,
  );
  const rewardPrice = rewardLine?.menuItem?.priceInCents ?? 0;

  const lines = order.items.map((item) => {
    const unitPrice = item === rewardLine ? rewardPrice : item.unitPriceInCents;
    return {
      id: item.id,
      dishId: item.menuItem?.externalId ?? null,
      name: item.name,
      quantity: item.quantity,
      unitPrice,
      options: item.modifiers.map((m) => ({
        optionId: m.modifier?.externalId ?? null,
        name: m.name,
        quantity: m.quantity,
        price: m.priceInCents,
      })),
      note: item.notes,
      taxPercent: taxPercent(item),
      total: lineUnitPriceInCents({ unitPriceInCents: unitPrice, modifiers: item.modifiers }) * item.quantity,
    };
  });

  const lineDiscounts = order.items.filter((i) => i.discountInCents > 0);
  const orderDiscount = order.discountInCents - lineDiscounts.reduce((sum, i) => sum + i.discountInCents, 0);

  return {
    id: order.id,
    version: order.posPendingVersion,
    status: order.cancelledAt ? 'cancelled' : 'placed',
    code: String(order.orderNumber),
    placedAt: order.createdAt,
    acceptBy: order.acceptBy,
    guest: { name: order.customerName, phone: order.customerPhone },
    pickup: { type: order.scheduledFor ? 'scheduled' : 'asap', requestedAt: order.scheduledFor },
    note: order.notes,
    payment: 'pay_at_pickup',
    lines,
    discounts: [
      ...(rewardLine && rewardPrice > 0
        ? [{ lineId: rewardLine.id, amount: rewardPrice, name: 'Loyalty reward', code: null }]
        : []),
      ...lineDiscounts.map((i) => couponDiscount(i.id, i.discountInCents)),
      ...(orderDiscount > 0 ? [couponDiscount(null, orderDiscount)] : []),
    ],
    subtotal: order.subtotalInCents + rewardPrice,
    discountTotal: order.discountInCents + rewardPrice,
    taxes: computeOrderTaxes(
      order.items.map((i) => ({ ...i, taxRatePercent: taxPercent(i) })),
      orderDiscount,
    ),
    total: order.totalInCents,
    cancellation: order.cancelledAt
      ? {
          // Dashboard cancels always record the operator.
          by: order.cancelledBy ? 'restaurant' : 'timeout',
          reason: order.cancellationReason,
          at: order.cancelledAt,
        }
      : null,
  };
}
