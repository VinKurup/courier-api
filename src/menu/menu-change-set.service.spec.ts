import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorefrontCacheService } from 'src/storefronts/storefront-cache.service';
import { MenuChangeSetService } from './menu-change-set.service';

function makeCacheMock() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? undefined),
    set: vi.fn(async (k: string, v: unknown) => {
      store.set(k, JSON.parse(JSON.stringify(v))); // serialize like Redis/Keyv does
    }),
    del: vi.fn(async (k: string) => {
      store.delete(k);
    }),
  };
}

/** Linked ids all belong to the organization, except those starting with "other_". */
const findOwn = () =>
  vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.filter((id) => !id.startsWith('other_')).map((id) => ({ id })),
  );

function makePrismaMock() {
  return {
    menuItem: { create: vi.fn(), findFirst: vi.fn(), findMany: findOwn(), update: vi.fn() },
    menuCategory: { create: vi.fn(), findFirst: vi.fn(), findMany: findOwn(), update: vi.fn(), delete: vi.fn() },
    menuCategoryItem: { deleteMany: vi.fn(), create: vi.fn() },
    restaurant: { findFirst: vi.fn(), count: vi.fn().mockResolvedValue(0) },
    modifierGroup: { create: vi.fn(), findFirst: vi.fn(), findMany: findOwn(), update: vi.fn(), delete: vi.fn() },
    modifier: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn(), delete: vi.fn(), aggregate: vi.fn() },
    menuItemModifierGroup: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    $transaction: vi.fn(),
  };
}

describe('MenuChangeSetService — cache CRUD', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        MenuChangeSetService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('getActive returns null when nothing is staged', async () => {
    expect(await service.getActive('org_1')).toBeNull();
  });

  it('appendOp creates a set with one op and persists it under the org key', async () => {
    const set = await service.appendOp('org_1', {
      type: 'createItem',
      args: { name: 'Margherita Pizza', price_in_cents: 1400 },
      summary: 'Add "Margherita Pizza" ($14.00)',
    });
    expect(set.organizationId).toBe('org_1');
    expect(set.ops).toHaveLength(1);
    expect(set.ops[0]).toMatchObject({ type: 'createItem', summary: 'Add "Margherita Pizza" ($14.00)' });
    expect(set.ops[0].opId).toBeTruthy();
    expect(cache.set).toHaveBeenCalledWith('menu-change-set:org_1', set, expect.any(Number));
    expect(await service.getActive('org_1')).toEqual(set);
  });

  it('appendOp accumulates onto the same set (stable changeSetId)', async () => {
    const first = await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 'a' });
    const second = await service.appendOp('org_1', { type: 'updateItem', args: {}, summary: 'b' });
    expect(second.changeSetId).toBe(first.changeSetId);
    expect(second.ops).toHaveLength(2);
  });

  it('change-sets are isolated per organization', async () => {
    await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 'a' });
    expect(await service.getActive('org_2')).toBeNull();
  });

  it('discard clears the org change-set', async () => {
    await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 'a' });
    await service.discard('org_1');
    expect(await service.getActive('org_1')).toBeNull();
  });
});

describe('MenuChangeSetService — confirm', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
    // Function-form transaction: run the callback with the prisma mock as `tx`.
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
    const moduleRef = await Test.createTestingModule({
      providers: [
        MenuChangeSetService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('throws when there is nothing to confirm', async () => {
    await expect(service.confirm('org_1')).rejects.toThrow('No pending menu changes');
  });

  it('with a POS, only applies new photos and descriptions', async () => {
    prisma.restaurant.count.mockResolvedValue(1);
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_9' });
    const stage = (args: object) =>
      service.appendOp('org_1', { type: 'updateItem', args: { item_id: 'item_9', ...args }, summary: '' });
    await stage({ description: 'Slow-cooked broth', image_url: 'https://img' });
    expect(await service.confirm('org_1')).toEqual({ applied: 1 });
    await stage({ description: 'x', price_in_cents: 900 });
    await expect(service.confirm('org_1')).rejects.toThrow("restaurant's POS");
  });

  it('applies a createItem op and clears the set', async () => {
    prisma.menuItem.create.mockResolvedValue({ id: 'item_1' });
    await service.appendOp('org_1', {
      type: 'createItem',
      args: { name: 'Margherita Pizza', price_in_cents: 1400, category_ids: ['cat_1'] },
      summary: 'Add "Margherita Pizza" ($14.00)',
    });

    const result = await service.confirm('org_1');

    expect(result).toEqual({ applied: 1 });
    expect(prisma.menuItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org_1',
        name: 'Margherita Pizza',
        priceInCents: 1400,
        categories: { create: [{ categoryId: 'cat_1', sortOrder: 0 }] },
      }),
    });
    expect(await service.getActive('org_1')).toBeNull();
  });

  it('applies an updateItem op (org-scoped lookup + mapped fields)', async () => {
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_9', name: 'Old' });
    prisma.menuItem.update.mockResolvedValue({ id: 'item_9', name: 'New' });
    await service.appendOp('org_1', {
      type: 'updateItem',
      args: { item_id: 'item_9', name: 'New', price_in_cents: 999 },
      summary: 'Update "Old"',
    });

    await service.confirm('org_1');

    expect(prisma.menuItem.findFirst).toHaveBeenCalledWith({
      where: { id: 'item_9', organizationId: 'org_1' },
    });
    expect(prisma.menuItem.update).toHaveBeenCalledWith({
      where: { id: 'item_9' },
      data: { name: 'New', priceInCents: 999 },
    });
  });

  it('rejects (rolls back) when an updateItem target no longer exists', async () => {
    prisma.menuItem.findFirst.mockResolvedValue(null);
    await service.appendOp('org_1', {
      type: 'updateItem',
      args: { item_id: 'gone', name: 'X' },
      summary: 'Update gone',
    });
    await expect(service.confirm('org_1')).rejects.toThrow('no longer exists');
    // The mock $transaction propagates the throw before cache.del is reached — this
    // verifies the control-flow contract (cache not cleared on failure), not real DB
    // rollback (that belongs to integration tests). Set is preserved for retry/discard.
    expect(await service.getActive('org_1')).not.toBeNull();
  });
});

describe('MenuChangeSetService — temp-ID machinery', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
    const moduleRef = await Test.createTestingModule({
      providers: [
        MenuChangeSetService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('newTempId returns a tmp_-prefixed id', () => {
    expect(service.newTempId()).toMatch(/^tmp_[0-9a-f]+$/);
  });

  it('appendOp persists the tempId on the op', async () => {
    const set = await service.appendOp('org_1', {
      type: 'createItem',
      args: { name: 'X', price_in_cents: 1 },
      summary: 's',
      tempId: 'tmp_abc',
    });
    expect(set.ops[0].tempId).toBe('tmp_abc');
  });

  it('unresolvedTempRefs flags tmp_ ids with no matching create op of the type', async () => {
    const set = await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 's', tempId: 'tmp_item' });
    expect(service.unresolvedTempRefs(set, ['real_1', 'tmp_item'], 'createItem')).toEqual([]);
    expect(service.unresolvedTempRefs(set, ['tmp_missing'], 'createItem')).toEqual(['tmp_missing']);
    expect(service.unresolvedTempRefs(set, ['tmp_item'], 'createCategory')).toEqual(['tmp_item']);
  });

  it('confirm resolves a temp item ref across ops (createItem tempId → updateItem item_id)', async () => {
    prisma.menuItem.create.mockResolvedValue({ id: 'item_real' });
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_real', name: 'X' });
    prisma.menuItem.update.mockResolvedValue({ id: 'item_real' });
    await service.appendOp('org_1', {
      type: 'createItem',
      args: { name: 'X', price_in_cents: 100 },
      summary: 's',
      tempId: 'tmp_x',
    });
    await service.appendOp('org_1', {
      type: 'updateItem',
      args: { item_id: 'tmp_x', price_in_cents: 200 },
      summary: 's',
    });

    await service.confirm('org_1');

    expect(prisma.menuItem.findFirst).toHaveBeenCalledWith({ where: { id: 'item_real', organizationId: 'org_1' } });
    expect(prisma.menuItem.update).toHaveBeenCalledWith({ where: { id: 'item_real' }, data: { priceInCents: 200 } });
  });
});

describe('MenuChangeSetService — category ops', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
    const moduleRef = await Test.createTestingModule({
      providers: [
        MenuChangeSetService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('createCategory verifies the restaurant belongs to the org and records its tempId', async () => {
    prisma.restaurant.findFirst.mockResolvedValue({ id: 'rest_1' });
    prisma.menuCategory.create.mockResolvedValue({ id: 'cat_real' });
    await service.appendOp('org_1', {
      type: 'createCategory',
      args: { restaurant_id: 'rest_1', name: 'Specials' },
      summary: 's',
      tempId: 'tmp_cat',
    });
    await service.confirm('org_1');
    expect(prisma.restaurant.findFirst).toHaveBeenCalledWith({ where: { id: 'rest_1', organizationId: 'org_1' } });
    expect(prisma.menuCategory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ restaurantId: 'rest_1', name: 'Specials' }),
    });
  });

  it('cross-op: createCategory(tmp) then createItem referencing the temp category', async () => {
    prisma.restaurant.findFirst.mockResolvedValue({ id: 'rest_1' });
    prisma.menuCategory.create.mockResolvedValue({ id: 'cat_real' });
    prisma.menuItem.create.mockResolvedValue({ id: 'item_real' });
    await service.appendOp('org_1', {
      type: 'createCategory',
      args: { restaurant_id: 'rest_1', name: 'Pizzas' },
      summary: 's',
      tempId: 'tmp_cat',
    });
    await service.appendOp('org_1', {
      type: 'createItem',
      args: { name: 'Margherita', price_in_cents: 1400, category_ids: ['tmp_cat'] },
      summary: 's',
      tempId: 'tmp_item',
    });

    await service.confirm('org_1');

    expect(prisma.menuItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        categories: { create: [{ categoryId: 'cat_real', sortOrder: 0 }] },
      }),
    });
  });

  it('updateCategory resolves a temp ref and is org-scoped', async () => {
    prisma.restaurant.findFirst.mockResolvedValue({ id: 'rest_1' });
    prisma.menuCategory.create.mockResolvedValue({ id: 'cat_real' });
    prisma.menuCategory.findFirst.mockResolvedValue({ id: 'cat_real', name: 'Old' });
    prisma.menuCategory.update.mockResolvedValue({ id: 'cat_real', name: 'New' });
    await service.appendOp('org_1', {
      type: 'createCategory',
      args: { restaurant_id: 'rest_1', name: 'Old' },
      summary: 's',
      tempId: 'tmp_cat',
    });
    await service.appendOp('org_1', {
      type: 'updateCategory',
      args: { category_id: 'tmp_cat', name: 'New' },
      summary: 's',
    });
    await service.confirm('org_1');
    expect(prisma.menuCategory.findFirst).toHaveBeenCalledWith({
      where: { id: 'cat_real', restaurant: { organizationId: 'org_1' } },
    });
    expect(prisma.menuCategory.update).toHaveBeenCalledWith({ where: { id: 'cat_real' }, data: { name: 'New' } });
  });

  it('deleteCategory is org-scoped', async () => {
    prisma.menuCategory.findFirst.mockResolvedValue({ id: 'cat_x', name: 'Gone' });
    prisma.menuCategory.delete.mockResolvedValue({ id: 'cat_x' });
    await service.appendOp('org_1', { type: 'deleteCategory', args: { category_id: 'cat_x' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.menuCategory.delete).toHaveBeenCalledWith({ where: { id: 'cat_x' } });
  });

  it('assignItemToCategories replaces links, resolving temp refs', async () => {
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_x', name: 'Pie' });
    prisma.menuCategoryItem.deleteMany.mockResolvedValue({ count: 0 });
    prisma.menuCategoryItem.create.mockResolvedValue({});
    await service.appendOp('org_1', {
      type: 'assignItemToCategories',
      args: { item_id: 'item_x', category_ids: ['cat_a', 'cat_b'] },
      summary: 's',
    });
    await service.confirm('org_1');
    expect(prisma.menuCategoryItem.deleteMany).toHaveBeenCalledWith({ where: { itemId: 'item_x' } });
    expect(prisma.menuCategoryItem.create).toHaveBeenCalledWith({
      data: { categoryId: 'cat_a', itemId: 'item_x', sortOrder: 0 },
    });
    expect(prisma.menuCategoryItem.create).toHaveBeenCalledWith({
      data: { categoryId: 'cat_b', itemId: 'item_x', sortOrder: 1 },
    });
  });
});

describe('MenuChangeSetService — modifier ops', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
    const moduleRef = await Test.createTestingModule({
      providers: [
        MenuChangeSetService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('createModifierGroup creates org-scoped with nested modifiers + item attaches, records tempId', async () => {
    prisma.modifierGroup.create.mockResolvedValue({ id: 'grp_real' });
    await service.appendOp('org_1', {
      type: 'createModifierGroup',
      args: {
        name: 'Size',
        min_selections: 1,
        max_selections: 1,
        modifiers: [{ name: 'Large', price_in_cents: 200, is_default: true }],
        item_ids: ['item_1'],
      },
      summary: 's',
      tempId: 'tmp_grp',
    });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org_1',
        name: 'Size',
        minSelections: 1,
        maxSelections: 1,
        modifiers: { create: [{ name: 'Large', priceInCents: 200, isDefault: true, sortOrder: 0 }] },
        items: { create: [{ itemId: 'item_1', sortOrder: 0 }] },
      }),
    });
  });

  it('cross-op: createModifierGroup(tmp) then attach resolves the temp group id', async () => {
    prisma.modifierGroup.create.mockResolvedValue({ id: 'grp_real' });
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_real', name: 'Size' });
    prisma.menuItemModifierGroup.findUnique.mockResolvedValue(null);
    prisma.menuItemModifierGroup.create.mockResolvedValue({});
    await service.appendOp('org_1', {
      type: 'createModifierGroup',
      args: { name: 'Size' },
      summary: 's',
      tempId: 'tmp_grp',
    });
    await service.appendOp('org_1', {
      type: 'attachModifierGroupToItems',
      args: { group_id: 'tmp_grp', item_ids: ['item_9'] },
      summary: 's',
    });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.findFirst).toHaveBeenCalledWith({ where: { id: 'grp_real', organizationId: 'org_1' } });
    expect(prisma.menuItemModifierGroup.create).toHaveBeenCalledWith({
      data: { itemId: 'item_9', groupId: 'grp_real', sortOrder: 0 },
    });
  });

  it('addModifier appends with sortOrder = max+1, org-scoped via group', async () => {
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_1', name: 'Size' });
    prisma.modifier.aggregate.mockResolvedValue({ _max: { sortOrder: 2 } });
    prisma.modifier.create.mockResolvedValue({ id: 'mod_1' });
    await service.appendOp('org_1', {
      type: 'addModifier',
      args: { group_id: 'grp_1', name: 'XL', price_in_cents: 300 },
      summary: 's',
    });
    await service.confirm('org_1');
    expect(prisma.modifier.create).toHaveBeenCalledWith({
      data: { groupId: 'grp_1', name: 'XL', priceInCents: 300, isDefault: false, sortOrder: 3 },
    });
  });

  it('updateModifier is scoped via group.organizationId', async () => {
    prisma.modifier.findFirst.mockResolvedValue({ id: 'mod_1', name: 'L' });
    prisma.modifier.update.mockResolvedValue({ id: 'mod_1' });
    await service.appendOp('org_1', {
      type: 'updateModifier',
      args: { modifier_id: 'mod_1', price_in_cents: 250, is_available: false },
      summary: 's',
    });
    await service.confirm('org_1');
    expect(prisma.modifier.findFirst).toHaveBeenCalledWith({
      where: { id: 'mod_1', group: { organizationId: 'org_1' } },
    });
    expect(prisma.modifier.update).toHaveBeenCalledWith({
      where: { id: 'mod_1' },
      data: { priceInCents: 250, isAvailable: false },
    });
  });

  it('removeModifier deletes scoped via group', async () => {
    prisma.modifier.findFirst.mockResolvedValue({ id: 'mod_1', name: 'L' });
    prisma.modifier.delete.mockResolvedValue({ id: 'mod_1' });
    await service.appendOp('org_1', { type: 'removeModifier', args: { modifier_id: 'mod_1' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifier.delete).toHaveBeenCalledWith({ where: { id: 'mod_1' } });
  });

  it('updateModifierGroup + deleteModifierGroup are org-scoped', async () => {
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_1', name: 'Size' });
    prisma.modifierGroup.update.mockResolvedValue({ id: 'grp_1' });
    prisma.modifierGroup.delete.mockResolvedValue({ id: 'grp_1' });
    await service.appendOp('org_1', {
      type: 'updateModifierGroup',
      args: { group_id: 'grp_1', name: 'Sizes' },
      summary: 's',
    });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.update).toHaveBeenCalledWith({ where: { id: 'grp_1' }, data: { name: 'Sizes' } });
    await service.appendOp('org_1', { type: 'deleteModifierGroup', args: { group_id: 'grp_1' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.delete).toHaveBeenCalledWith({ where: { id: 'grp_1' } });
  });

  it('detachModifierGroupFromItems deletes the links', async () => {
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_1', name: 'Size' });
    prisma.menuItemModifierGroup.deleteMany.mockResolvedValue({ count: 2 });
    await service.appendOp('org_1', {
      type: 'detachModifierGroupFromItems',
      args: { group_id: 'grp_1', item_ids: ['i1', 'i2'] },
      summary: 's',
    });
    await service.confirm('org_1');
    expect(prisma.menuItemModifierGroup.deleteMany).toHaveBeenCalledWith({
      where: { groupId: 'grp_1', itemId: { in: ['i1', 'i2'] } },
    });
  });

  it.each([
    ['createItem', { name: 'Pho', price_in_cents: 1400, category_ids: ['cat_1', 'other_cat'] }],
    ['createItem', { name: 'Pho', price_in_cents: 1400, modifier_group_ids: ['other_grp'] }],
    ['assignItemToCategories', { item_id: 'item_1', category_ids: ['other_cat'] }],
    ['createModifierGroup', { name: 'Size', item_ids: ['other_item'] }],
    ['attachModifierGroupToItems', { group_id: 'grp_1', item_ids: ['other_item'] }],
  ] as const)("%s refuses another organization's ids before it writes", async (type, args) => {
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_1' });
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_1' });
    await service.appendOp('org_1', { type, args, summary: 's' });
    await expect(service.confirm('org_1')).rejects.toThrow(/not found: other_/);
    for (const write of [
      prisma.menuItem.create,
      prisma.menuCategoryItem.deleteMany,
      prisma.menuCategoryItem.create,
      prisma.modifierGroup.create,
      prisma.menuItemModifierGroup.create,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }
  });
});
