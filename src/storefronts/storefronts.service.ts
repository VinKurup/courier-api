import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { RestaurantsService } from 'src/restaurants/restaurants.service';

@Injectable()
export class StorefrontsService {
  private readonly baseDomain: string;

  constructor(
    private prisma: PrismaService,
    private restaurants: RestaurantsService,
  ) {
    this.baseDomain = (
      process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com'
    ).toLowerCase();
  }

  /**
   * Resolve a hostname to a storefront + the org's primary restaurant + menu.
   *
   * Resolution order:
   *  1. Exact match against Storefront.customDomain.
   *  2. Subdomain of STOREFRONT_BASE_DOMAIN → match against Storefront.subdomain.
   *
   * The hostname may include a port (e.g. localhost:5174); we strip it before lookup.
   */
  async findByHost(rawHost: string) {
    const host = rawHost.toLowerCase().split(':')[0];
    if (!host) return null;

    const storefront = await this.lookupStorefront(host);
    if (!storefront || !storefront.isLive) return null;

    const restaurant = await this.prisma.restaurant.findFirst({
      where: { organizationId: storefront.organizationId, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!restaurant) return null;

    const menu = await this.restaurants.getMenuCategories(restaurant.id);

    return {
      storefront,
      restaurant: {
        ...restaurant,
        organization: {
          id: storefront.organizationId,
          storefront,
        },
      },
      menu,
    };
  }

  private async lookupStorefront(host: string) {
    const byCustomDomain = await this.prisma.storefront.findUnique({
      where: { customDomain: host },
    });
    if (byCustomDomain) return byCustomDomain;

    const subdomain = this.extractSubdomain(host);
    if (!subdomain) return null;

    return this.prisma.storefront.findUnique({ where: { subdomain } });
  }

  /**
   * Returns the subdomain portion if `host` is a subdomain of the base domain
   * or a `<sub>.localhost` dev hostname (which most browsers resolve to
   * 127.0.0.1 automatically — no hosts file required).
   */
  private extractSubdomain(host: string): string | null {
    if (host.endsWith('.localhost')) {
      const sub = host.slice(0, -'.localhost'.length);
      return sub || null;
    }
    const suffix = `.${this.baseDomain}`;
    if (host.endsWith(suffix)) {
      const sub = host.slice(0, -suffix.length);
      if (sub && !sub.includes('.')) return sub;
    }
    return null;
  }
}
