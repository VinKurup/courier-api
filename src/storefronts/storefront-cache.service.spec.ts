import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorefrontCacheService } from './storefront-cache.service';

function setup() {
  const cache = { get: vi.fn(), set: vi.fn(), del: vi.fn() };
  const prisma = { storefront: { findUnique: vi.fn() } };
  return { cache, prisma };
}

async function build(cache: unknown, prisma: unknown) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      StorefrontCacheService,
      { provide: PrismaService, useValue: prisma },
      { provide: CACHE_MANAGER, useValue: cache },
    ],
  }).compile();
  return moduleRef.get(StorefrontCacheService);
}

describe('StorefrontCacheService.invalidateOrg', () => {
  let cache: ReturnType<typeof setup>['cache'];
  let prisma: ReturnType<typeof setup>['prisma'];

  beforeEach(() => {
    ({ cache, prisma } = setup());
  });

  it('busts subdomain, custom domain, and www variant keys', async () => {
    prisma.storefront.findUnique.mockResolvedValue({
      subdomain: 'saigon-taste',
      customDomain: 'saigontasteyeg.com',
    });
    const svc = await build(cache, prisma);

    await svc.invalidateOrg('org_123');

    const deleted = cache.del.mock.calls.map((c) => c[0]);
    expect(deleted).toEqual(
      expect.arrayContaining([
        'storefront:by-host:saigon-taste.runyourtable.com',
        'storefront:by-host:saigontasteyeg.com',
        'storefront:by-host:www.saigontasteyeg.com',
      ]),
    );
    expect(deleted).toHaveLength(3);
  });

  it('busts only the subdomain key when there is no custom domain', async () => {
    prisma.storefront.findUnique.mockResolvedValue({
      subdomain: 'saigon-taste',
      customDomain: null,
    });
    const svc = await build(cache, prisma);

    await svc.invalidateOrg('org_123');

    expect(cache.del.mock.calls.map((c) => c[0])).toEqual([
      'storefront:by-host:saigon-taste.runyourtable.com',
    ]);
  });

  it('is a no-op when the org has no storefront', async () => {
    prisma.storefront.findUnique.mockResolvedValue(null);
    const svc = await build(cache, prisma);

    await svc.invalidateOrg('org_123');

    expect(cache.del).not.toHaveBeenCalled();
  });

  it('never throws when the cache backend fails', async () => {
    prisma.storefront.findUnique.mockResolvedValue({
      subdomain: 'saigon-taste',
      customDomain: null,
    });
    cache.del.mockRejectedValue(new Error('redis down'));
    const svc = await build(cache, prisma);

    await expect(svc.invalidateOrg('org_123')).resolves.toBeUndefined();
  });
});
