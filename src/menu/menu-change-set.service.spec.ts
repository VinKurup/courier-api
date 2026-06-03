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
