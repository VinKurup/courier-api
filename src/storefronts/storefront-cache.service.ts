import { Inject, Injectable, Logger } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * TTL for the cached `GET /v1/storefronts/by-host` payload. The storefront is
 * near-static and every operator edit invalidates explicitly (see
 * `invalidateOrg` callers), so this is only a backstop for changes with no edit
 * event — chiefly carousel slides whose coupon is scheduled to start/expire at
 * a wall-clock time. Raise it if coupon scheduling precision doesn't matter.
 */
const TTL_MS = 5 * 60 * 1000;

/**
 * Owns the by-host payload cache: key scheme, read/write, and per-org
 * invalidation. Depends only on Prisma + the cache manager so any write service
 * can inject it to bust the cache after an edit without creating a dependency
 * cycle back into StorefrontsService.
 */
@Injectable()
export class StorefrontCacheService {
  private readonly logger = new Logger(StorefrontCacheService.name);
  private readonly baseDomain: string;

  constructor(
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly prisma: PrismaService,
  ) {
    this.baseDomain = (process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com').toLowerCase();
  }

  private key(host: string): string {
    return `storefront:by-host:${host}`;
  }

  async get<T>(host: string): Promise<T | null> {
    try {
      return (await this.cache.get<T>(this.key(host))) ?? null;
    } catch (err) {
      this.logger.warn(`cache get failed for ${host}: ${String(err)}`);
      return null;
    }
  }

  async set(host: string, payload: unknown): Promise<void> {
    try {
      await this.cache.set(this.key(host), payload, TTL_MS);
    } catch (err) {
      this.logger.warn(`cache set failed for ${host}: ${String(err)}`);
    }
  }

  /**
   * Drop the cached payload for every hostname that resolves to this org's
   * storefront: the platform subdomain plus the custom domain and its www
   * variant. Called after any edit that changes the public payload. Never
   * throws — a cache failure must not break the write that triggered it.
   */
  async invalidateOrg(organizationId: string): Promise<void> {
    try {
      const sf = await this.prisma.storefront.findUnique({
        where: { organizationId },
        select: { subdomain: true, customDomain: true },
      });
      if (!sf) return;
      const hosts: string[] = [];
      if (sf.subdomain) hosts.push(`${sf.subdomain}.${this.baseDomain}`);
      if (sf.customDomain) {
        const domain = sf.customDomain.toLowerCase();
        hosts.push(domain, `www.${domain}`);
      }
      await Promise.all(hosts.map((host) => this.cache.del(this.key(host))));
    } catch (err) {
      this.logger.warn(`cache invalidate failed for org ${organizationId}: ${String(err)}`);
    }
  }
}
