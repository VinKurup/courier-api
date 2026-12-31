import { priceOrderItems } from './price-order-items';

const menuItem = {
  id: 'm1',
  name: 'Pho',
  priceInCents: 1000,
  modifierGroups: [
    {
      group: {
        name: 'Size',
        minSelections: 1,
        maxSelections: 1,
        modifiers: [
          { id: 'reg', name: 'Regular', priceInCents: 0 },
          { id: 'lg', name: 'Large', priceInCents: 100 },
        ],
      },
    },
  ],
};

const restaurant = { id: 'r1', province: 'AB', collectsTax: true, posEnabled: true };

function price(item: object, found: unknown[] = [menuItem], stock?: object) {
  const findMany = vi.fn().mockResolvedValue(found);
  const dto = { menuItemId: 'm1', name: 'Pho', quantity: 2, unitPriceInCents: 1, ...item };
  return {
    run: priceOrderItems(
      { menuItem: { findMany }, posStock: { findFirst: vi.fn().mockResolvedValue(stock && { stock }) } } as never,
      restaurant,
      [dto],
    ),
    findMany,
  };
}
const large = { modifierId: 'lg', name: 'Large', priceInCents: 1 };

describe('priceOrderItems', () => {
  it("keeps the POS's taxes on POS dishes and the restaurant's rate on others", async () => {
    const pst = { id: 'pst', name: 'PST', percent: 7 };
    const taxes = async (externalId: string | null) =>
      (await price({ modifiers: [large] }, [{ ...menuItem, externalId, taxes: [pst] }]).run)[0].taxes;
    expect(await taxes('xp-1')).toEqual([pst]);
    expect(await taxes(null)).toEqual([{ id: null, name: 'Tax', percent: 5 }]);
  });

  it('uses menu prices, not client prices, and charges extras for every unit', async () => {
    const { run } = price({ modifiers: [large] });
    expect(await run).toEqual([
      expect.objectContaining({
        unitPriceInCents: 1000,
        totalInCents: 2200,
        modifiers: [{ modifierId: 'lg', name: 'Large', priceInCents: 100, quantity: 1 }],
      }),
    ]);
  });

  it("only looks up in-stock items on this restaurant's orderable menu", async () => {
    const { run, findMany } = price({}, []);
    await expect(run).rejects.toThrow('Pho is no longer available');
    expect(findMany.mock.calls[0][0].where).toEqual({
      id: { in: ['m1'] },
      status: 'ACTIVE',
      archivedAt: null,
      categories: { some: { category: { restaurantId: 'r1', isActive: true, isOrderable: true } } },
    });
  });

  it('rejects dishes and options the POS says are out, until they are back', async () => {
    const dish = {
      ...menuItem,
      externalId: 'xp-1',
      modifierGroups: [
        { group: { ...menuItem.modifierGroups[0].group, modifiers: [{ ...large, id: 'lg', externalId: 'xp-lg' }] } },
      ],
    };
    const order = (stock: object) =>
      price({ modifiers: [large] }, [structuredClone(dish)], { dishes: [], options: [], ...stock }).run;
    await expect(order({ dishes: [{ id: 'xp-1', until: null }] })).rejects.toThrow('Pho is no longer available');
    await expect(order({ options: [{ id: 'xp-lg', until: null }] })).rejects.toThrow('Large is no longer available');
    await expect(order({ dishes: [{ id: 'xp-1', until: '2020-01-01T00:00:00Z' }] })).resolves.toHaveLength(1);
  });

  it('rejects items without a menu id', async () => {
    await expect(price({ menuItemId: undefined }).run).rejects.toThrow('no longer available');
  });

  it('rejects unknown or out-of-stock options', async () => {
    await expect(price({ modifiers: [{ ...large, modifierId: 'gone' }] }).run).rejects.toThrow('no longer available');
  });

  it('rejects missing required choices and too many choices', async () => {
    await expect(price({ modifiers: [] }).run).rejects.toThrow('Size');
    await expect(price({ modifiers: [{ ...large, quantity: 2 }] }).run).rejects.toThrow('Size');
  });
});
