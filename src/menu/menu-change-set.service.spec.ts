import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { PrismaService } from 'src/prisma/prisma.service';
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

function makePrismaMock() {
  return {
    menuItem: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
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
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('throws when there is nothing to confirm', async () => {
    await expect(service.confirm('org_1')).rejects.toThrow('No pending menu changes');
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
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('newTempId returns a tmp_-prefixed id', () => {
    expect(service.newTempId()).toMatch(/^tmp_[0-9a-f]+$/);
  });

  it('appendOp persists the tempId on the op', async () => {
    const set = await service.appendOp('org_1', { type: 'createItem', args: { name: 'X', price_in_cents: 1 }, summary: 's', tempId: 'tmp_abc' });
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
    await service.appendOp('org_1', { type: 'createItem', args: { name: 'X', price_in_cents: 100 }, summary: 's', tempId: 'tmp_x' });
    await service.appendOp('org_1', { type: 'updateItem', args: { item_id: 'tmp_x', price_in_cents: 200 }, summary: 's' });

    await service.confirm('org_1');

    expect(prisma.menuItem.findFirst).toHaveBeenCalledWith({ where: { id: 'item_real', organizationId: 'org_1' } });
    expect(prisma.menuItem.update).toHaveBeenCalledWith({ where: { id: 'item_real' }, data: { priceInCents: 200 } });
  });
});
