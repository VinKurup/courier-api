import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorefrontsService } from 'src/storefronts/storefronts.service';
import {
  heroImageFromSections,
  injectSeoHead,
  renderRobotsTxt,
  renderSeoHead,
  renderSitemapIndex,
  renderSitemapXml,
  type SeoPayload,
  type SeoRoute,
} from './seo.renderer';

/**
 * Bridges the pure renderer to live Prisma data.
 *
 * Resolution: every incoming hostname is run through StorefrontsService.findByHost.
 * A match means "this is a live tenant" — robots/sitemap behave accordingly and
 * the HTML catch-all serves the SPA shell with injected SEO. A miss means
 * either the primary API host or an unknown host — robots disallows everything
 * and the catch-all bows out.
 *
 * Host source: callers pass `req.hostname`, not the raw Host header. Subdomain
 * tenants (`*.runyourtable.com`) reach the API directly, so Host is the tenant
 * host. Custom-domain tenants are proxied through the Cloudflare edge worker
 * (see CUSTOM_DOMAIN_SETUP.md), which rewrites Host to api.runyourtable.com and
 * carries the real tenant host in X-Forwarded-Host. With `trust proxy` enabled
 * (main.ts), Express's `req.hostname` reads X-Forwarded-Host, so both paths
 * resolve to the right storefront and get identical SEO.
 *
 * The SPA shell is read once from disk and cached in memory; we only reload
 * in dev. SEO content is per-request (cheap — same DB lookup the SPA needs anyway).
 */
@Injectable()
export class SeoService {
  private readonly logger = new Logger(SeoService.name);
  private readonly baseDomain: string;
  private readonly distPath: string | null;
  private readonly isProd: boolean;
  private cachedIndexHtml: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storefronts: StorefrontsService,
  ) {
    this.baseDomain = (process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com').toLowerCase();
    this.distPath = process.env.STOREFRONT_DIST_PATH ?? null;
    this.isProd = process.env.NODE_ENV === 'production';
  }

  hasDistPath(): boolean {
    return this.distPath !== null;
  }

  async buildRobotsTxt(rawHost: string, scheme: string): Promise<string> {
    const host = normalizeHost(rawHost);
    const result = host ? await this.storefronts.findByHost(host) : null;
    return renderRobotsTxt({
      baseUrl: `${scheme}://${rawHost}`,
      isTenantHost: !!result,
    });
  }

  async buildSitemap(rawHost: string, scheme: string): Promise<string | null> {
    const host = normalizeHost(rawHost);
    if (!host) return null;
    const result = await this.storefronts.findByHost(host);
    if (!result) return null;
    // findByHost may be served from the Redis cache, where the payload was
    // round-tripped through JSON — so updatedAt can be an ISO string, not a
    // Date. Coerce back to a Date so the renderer's toISOString() holds.
    const rawUpdatedAt = (result.storefront as { updatedAt?: Date | string | null }).updatedAt;
    const lastmod = rawUpdatedAt ? new Date(rawUpdatedAt) : null;
    return renderSitemapXml({
      baseUrl: `${scheme}://${rawHost}`,
      acceptsReservations: result.restaurant.acceptsReservations,
      lastmod,
    });
  }

  async buildSitemapIndex(scheme: string): Promise<string> {
    const storefronts = await this.prisma.storefront.findMany({
      where: { isLive: true },
      select: { subdomain: true, customDomain: true, updatedAt: true },
    });
    const entries = storefronts.map((sf) => {
      const host = sf.customDomain ?? `${sf.subdomain}.${this.baseDomain}`;
      return { loc: `${scheme}://${host}/sitemap.xml`, lastmod: sf.updatedAt };
    });
    return renderSitemapIndex(entries);
  }

  /**
   * Resolve a host + path to the per-tenant <head> fragment (title, meta,
   * canonical, favicon, JSON-LD), or null if the host isn't a live storefront.
   *
   * This is the shared SEO core. It has no dependency on the SPA dist, so it
   * works even when the storefront HTML is served elsewhere (e.g. a static
   * Render deploy): the edge worker calls GET /v1/seo/head and splices the
   * fragment into the shell. tryRenderTenantHtml reuses it for the in-API path.
   */
  async buildSeoHead(rawHost: string, urlPath: string, scheme: string): Promise<string | null> {
    const host = normalizeHost(rawHost);
    if (!host) return null;

    const result = await this.storefronts.findByHost(host);
    if (!result) return null;

    const operatingHours = await this.prisma.operatingHour.findMany({
      where: { restaurantId: result.restaurant.id },
      select: { dayOfWeek: true, openTime: true, closeTime: true },
    });

    const canonicalHost = result.storefront.customDomain ?? `${result.storefront.subdomain}.${this.baseDomain}`;
    const canonicalUrl = `${scheme}://${canonicalHost}${urlPath === '' ? '/' : urlPath}`;

    const payload: SeoPayload = {
      storefront: {
        seoTitle: result.storefront.seoTitle ?? null,
        seoDescription: result.storefront.seoDescription ?? null,
        faviconUrl: result.storefront.faviconUrl ?? null,
        theme: result.storefront.theme,
        heroImageUrl: heroImageFromSections(result.storefront.sections),
      },
      restaurant: {
        name: result.restaurant.name,
        address: result.restaurant.address,
        address2: result.restaurant.address2 ?? null,
        city: result.restaurant.city,
        province: result.restaurant.province,
        postalCode: result.restaurant.postalCode,
        country: result.restaurant.country,
        lat: result.restaurant.lat,
        lng: result.restaurant.lng,
        phone: result.restaurant.phone,
        email: result.restaurant.email ?? null,
        acceptsReservations: result.restaurant.acceptsReservations,
      },
      menu: result.menu.map((cat) => ({
        name: cat.name,
        description: cat.description ?? null,
        items: cat.items.map((ci) => ({
          item: {
            name: ci.item.name,
            description: ci.item.description ?? null,
            priceInCents: ci.item.priceInCents,
            imageUrl: ci.item.imageUrl ?? null,
          },
        })),
      })),
      operatingHours,
    };

    return renderSeoHead({
      payload,
      route: pathToRoute(urlPath),
      canonicalUrl,
    });
  }

  /**
   * Returns the SPA shell with per-tenant SEO injected, or null if the host
   * doesn't resolve to a live storefront (or no dist is configured — e.g. dev,
   * or the static-host deployment where the edge worker handles injection).
   * Returning null lets the caller fall through to a 404 or to the next handler.
   */
  async tryRenderTenantHtml(rawHost: string, urlPath: string, scheme: string): Promise<string | null> {
    if (!this.distPath) return null;
    const headFragment = await this.buildSeoHead(rawHost, urlPath, scheme);
    if (!headFragment) return null;
    const indexHtml = await this.loadIndexHtml();
    if (!indexHtml) return null;
    return injectSeoHead(indexHtml, headFragment);
  }

  private async loadIndexHtml(): Promise<string | null> {
    if (!this.distPath) return null;
    if (this.cachedIndexHtml && this.isProd) return this.cachedIndexHtml;
    try {
      const html = await readFile(join(this.distPath, 'index.html'), 'utf-8');
      this.cachedIndexHtml = html;
      return html;
    } catch (err) {
      this.logger.error(`Failed to read storefront index.html from ${this.distPath}`, err);
      return null;
    }
  }
}

function normalizeHost(rawHost: string): string | null {
  const host = rawHost.toLowerCase().split(':')[0];
  return host || null;
}

function pathToRoute(urlPath: string): SeoRoute {
  if (urlPath === '/menu' || urlPath.startsWith('/menu/')) return 'menu';
  if (urlPath === '/book' || urlPath.startsWith('/book/')) return 'book';
  return 'home';
}
