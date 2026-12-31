import { toPosOrder } from './pos-order.mapper';

const line = (over: object) => ({
  id: 'l1',
  menuItemId: 'm1',
  name: 'Pho',
  quantity: 2,
  unitPriceInCents: 1200,
  totalInCents: 2600,
  taxes: null,
  discountInCents: 0,
  notes: null,
  menuItem: { externalId: 'xp-dish-17', priceInCents: 1200 },
  modifiers: [{ name: 'Large', priceInCents: 100, quantity: 1, modifier: { externalId: 'xp-opt-3' } }],
  ...over,
});
const order = (over: object = {}) =>
  toPosOrder({
    id: 'o1',
    orderNumber: 1042,
    posPendingVersion: 1,
    restaurant: { province: 'AB', collectsTax: true },
    items: [
      line({}),
      line({
        id: 'l2',
        menuItemId: 'm2',
        quantity: 1,
        unitPriceInCents: 0,
        totalInCents: 0,
        menuItem: { externalId: 'xp-dish-4', priceInCents: 650 },
        modifiers: [],
      }),
    ],
    couponUsages: [{ coupon: { code: 'FIVE', description: '$5 off' } }],
    loyaltyReward: { menuItemId: 'm2' },
    subtotalInCents: 2600,
    discountInCents: 500,
    taxInCents: 105,
    totalInCents: 2205,
    cancelledAt: null,
    ...over,
  } as never);

describe('toPosOrder', () => {
  it('sends full prices with the reward and the coupon as separate discounts', () => {
    const o = order();
    expect(o.lines.map((l) => [l.dishId, l.unitPrice, l.total])).toEqual([
      ['xp-dish-17', 1200, 2600],
      ['xp-dish-4', 650, 650],
    ]);
    expect(o.discounts).toEqual([
      { lineId: 'l2', amount: 650, name: 'Loyalty reward', code: null },
      { lineId: null, amount: 500, name: '$5 off', code: 'FIVE' },
    ]);
    expect(o).toMatchObject({
      subtotal: 3250,
      discountTotal: 1150,
      taxes: [{ taxRateId: null, name: 'Tax', percent: 5, taxable: 2100, amount: 105 }],
      total: 2205,
    });
  });

  it('lists each tax, with the order discount shared between the dishes', () => {
    const gst = { id: 'gst', name: 'GST', percent: 5 };
    const pst = { id: 'pst', name: 'PST', percent: 7 };
    const beer = { id: 'l3', menuItemId: 'm3', totalInCents: 1300, taxes: [gst, pst] };
    const o = order({ items: [line({ taxes: [gst] }), line(beer)], loyaltyReward: null, discountInCents: 300 });
    expect(o.lines.map((l) => l.taxRateIds)).toEqual([['gst'], ['gst', 'pst']]);
    expect(o.taxes).toEqual([
      { taxRateId: 'gst', name: 'GST', percent: 5, taxable: 3600, amount: 180 },
      { taxRateId: 'pst', name: 'PST', percent: 7, taxable: 1200, amount: 84 },
    ]);
  });

  it('puts a dish discount on its line', () => {
    const o = order({ items: [line({ discountInCents: 500 })], loyaltyReward: null });
    expect(o.discounts).toEqual([{ lineId: 'l1', amount: 500, name: '$5 off', code: 'FIVE' }]);
  });

  it('says who cancelled', () => {
    const cancelledAt = new Date();
    expect(order({ cancelledAt, cancelledBy: null })).toMatchObject({
      status: 'cancelled',
      cancellation: { by: 'timeout' },
    });
    expect(order({ cancelledAt, cancelledBy: 'u1' }).cancellation?.by).toBe('restaurant');
  });
});
