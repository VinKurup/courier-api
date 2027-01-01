import type { PrismaService } from 'src/prisma/prisma.service';
import type { StorefrontCacheService } from 'src/storefronts/storefront-cache.service';
import { RestaurantsService } from './restaurants.service';

describe('RestaurantsService.reorderCategories', () => {
  it('only reorders categories of that restaurant', async () => {
    const updateMany = vi.fn();
    const prisma = {
      restaurant: { findFirstOrThrow: vi.fn().mockResolvedValue({ id: 'r1' }), count: vi.fn().mockResolvedValue(0) },
      menuCategory: { update: vi.fn(), updateMany },
      $transaction: vi.fn(),
    };
    const service = new RestaurantsService(
      prisma as unknown as PrismaService,
      { invalidateOrg: vi.fn() } as unknown as StorefrontCacheService,
    );
    await service.reorderCategories('r1', 'org_1', ['cat_a', 'cat_b']);
    expect(prisma.menuCategory.update).not.toHaveBeenCalled();
    expect(updateMany.mock.calls).toEqual([
      [{ where: { id: 'cat_a', restaurantId: 'r1' }, data: { sortOrder: 0 } }],
      [{ where: { id: 'cat_b', restaurantId: 'r1' }, data: { sortOrder: 1 } }],
    ]);
  });
});
