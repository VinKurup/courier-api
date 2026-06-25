import { randomBytes } from 'node:crypto';
import { Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { Prisma } from 'src/generated/prisma/client';
import type { Storefront } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { RestaurantsService } from 'src/restaurants/restaurants.service';
import { isCouponLive } from 'src/coupons/coupons.service';
import { taxRateForRestaurant } from 'src/tax/canadian-tax';
import { resolveThemeFonts } from './fonts/font-catalog';
import { StorefrontCacheService } from './storefront-cache.service';

const PREVIEW_TOKEN_PREFIX = 'storefront_preview:';
const PREVIEW_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * Columns safe to serve on the unauthenticated by-host route. Whitelist (not
 * blacklist) so any column added later is excluded by default — notably omits
 * `draft` / `draftUpdatedAt` (operator's unpublished content) and the
 * Cloudflare custom-domain provisioning fields, none of which the storefront
 * client reads.
 */
const PUBLIC_STOREFRONT_SELECT = {
  id: true,
  organizationId: true,
  customDomain: true,
  subdomain: true,
  theme: true,
  sections: true,
  header: true,
  footer: true,
  seoTitle: true,
  seoDescription: true,
  faviconUrl: true,
  isLive: true,
  storefrontMode: true,
  updatedAt: true,
  createdAt: true,
} satisfies Prisma.StorefrontSelect;

interface CarouselSlide {
  image?: string;
  headline?: string;
  body?: string;
  ctaText?: string;
  ctaUrl?: string;
  couponId?: string;
}

interface StorefrontSection {
  id?: string;
  type?: string;
  props?: Record<string, unknown>;
}

/**
 * Content fields that flow through draft → publish. Settings like subdomain,
 * customDomain, isLive, and storefrontMode are NOT drafted — they update the
 * published row directly.
 */
export const STOREFRONT_CONTENT_FIELDS = [
  'theme',
  'sections',
  'header',
  'footer',
  'seoTitle',
  'seoDescription',
  'faviconUrl',
] as const;

export type StorefrontContentField = (typeof STOREFRONT_CONTENT_FIELDS)[number];

export type StorefrontContentPatch = Partial<Record<StorefrontContentField, unknown>>;

@Injectable()
export class StorefrontsService {
  private readonly baseDomain: string;

  constructor(
    private prisma: PrismaService,
    private restaurants: RestaurantsService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly storefrontCache: StorefrontCacheService,
  ) {
    this.baseDomain = (process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com').toLowerCase();
  }

  /**
   * Mint a short-lived token that grants read-only access to the org's draft
   * storefront via the public `GET /storefronts/preview` route. The dashboard
   * uses this to safely embed the operator's draft preview in an iframe on
   * the tenant subdomain (where the operator's auth cookies don't reach).
   *
   * Tokens carry the orgId — no claim a caller could forge to access another
   * org's draft.
   */
  async mintPreviewToken(orgId: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await this.cache.set(PREVIEW_TOKEN_PREFIX + token, { orgId }, PREVIEW_TOKEN_TTL_MS);
    return token;
  }

  async resolvePreviewToken(token: string): Promise<string> {
    if (!token) throw new UnauthorizedException('Missing preview token');
    const payload = await this.cache.get<{ orgId: string }>(PREVIEW_TOKEN_PREFIX + token);
    if (!payload?.orgId) throw new UnauthorizedException('Invalid or expired preview token');
    return payload.orgId;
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

    const cached =
      await this.storefrontCache.get<Awaited<ReturnType<StorefrontsService['buildByHostPayload']>>>(host);
    if (cached) return cached;

    const payload = await this.buildByHostPayload(host);
    // Only successful resolutions are cached. A miss (unknown host / not live)
    // stays uncached so flipping a storefront live shows up immediately.
    if (payload) await this.storefrontCache.set(host, payload);
    return payload;
  }

  private async buildByHostPayload(host: string) {
    const storefront = await this.lookupStorefront(host);
    if (!storefront || !storefront.isLive) return null;

    const restaurant = await this.prisma.restaurant.findFirst({
      where: { organizationId: storefront.organizationId, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!restaurant) return null;

    const [menu, operatingHours, loyaltyProgram] = await Promise.all([
      this.restaurants.getMenuCategories(restaurant.id),
      this.prisma.operatingHour.findMany({
        where: { restaurantId: restaurant.id },
        orderBy: { dayOfWeek: 'asc' },
      }),
      // The storefront gates all loyalty UI on isActive. Without this the
      // field is undefined client-side and loyalty never renders.
      this.prisma.loyaltyProgram.findUnique({
        where: { organizationId: storefront.organizationId },
        select: { isActive: true },
      }),
    ]);
    const filteredStorefront = withResolvedFonts(await this.hideDeadCarouselSlides(storefront));

    return {
      storefront: filteredStorefront,
      restaurant: {
        ...restaurant,
        // Computed so the storefront shows the same tax the server will charge.
        taxRatePercent: taxRateForRestaurant(restaurant),
        // Weekly hours so the storefront's Hours section renders the same
        // source of truth the open/closed logic uses — no free-text drift.
        operatingHours,
        organization: {
          id: storefront.organizationId,
          loyaltyProgram: loyaltyProgram ?? { isActive: false },
        },
      },
      menu,
    };
  }

  /**
   * Render-time filter: drop carousel slides whose `couponId` references a
   * coupon that is inactive, expired, or scheduled for the future. Slides
   * with no `couponId` (menu highlights, brand cards) pass through untouched.
   *
   * Does not mutate the DB — that's the weekly carousel-cleanup sweep's job.
   * Read-only filter on the response.
   */
  private async hideDeadCarouselSlides<T extends { sections: unknown; organizationId: string }>(
    storefront: T,
  ): Promise<T> {
    const sections = storefront.sections as StorefrontSection[] | null;
    if (!Array.isArray(sections)) return storefront;

    const couponIds = new Set<string>();
    for (const section of sections) {
      if (section?.type !== 'carousel') continue;
      const slides = section.props?.slides as CarouselSlide[] | undefined;
      if (!Array.isArray(slides)) continue;
      for (const slide of slides) {
        if (slide?.couponId) couponIds.add(slide.couponId);
      }
    }
    if (couponIds.size === 0) return storefront;

    const coupons = await this.prisma.coupon.findMany({
      where: {
        id: { in: [...couponIds] },
        organizationId: storefront.organizationId,
      },
      select: { id: true, isActive: true, startsAt: true, expiresAt: true },
    });
    const couponMap = new Map(coupons.map((c) => [c.id, c]));
    const now = new Date();

    const filteredSections = sections.map((section) => {
      if (section?.type !== 'carousel') return section;
      const slides = section.props?.slides as CarouselSlide[] | undefined;
      if (!Array.isArray(slides)) return section;
      const filtered = slides.filter((slide) => {
        if (!slide?.couponId) return true;
        const coupon = couponMap.get(slide.couponId);
        if (!coupon) return false;
        return isCouponLive(coupon, now);
      });
      if (filtered.length === slides.length) return section;
      return { ...section, props: { ...section.props, slides: filtered } };
    });

    return { ...storefront, sections: filteredSections as unknown } as T;
  }

  private async lookupStorefront(host: string) {
    // Try the host as registered, then the apex if it's a www variant. We
    // store the apex (`saigontasteyeg.com`) and expect `www.` to resolve to
    // the same storefront — Cloudflare delivers traffic on both since the
    // Worker Custom Domain is bound to each.
    const candidates = host.startsWith('www.') ? [host, host.slice(4)] : [host];
    for (const candidate of candidates) {
      const match = await this.prisma.storefront.findUnique({
        where: { customDomain: candidate },
        select: PUBLIC_STOREFRONT_SELECT,
      });
      if (match) return match;
    }

    const subdomain = this.extractSubdomain(host);
    if (!subdomain) return null;

    return this.prisma.storefront.findUnique({
      where: { subdomain },
      select: PUBLIC_STOREFRONT_SELECT,
    });
  }

  // ────────────────────────────────────────────────────────────────────────
  // Draft / publish helpers
  // ────────────────────────────────────────────────────────────────────────

  /**
   * Read the storefront, returning the effective working content (draft if
   * present, else published). The agent's GetStorefront uses this so successive
   * edits compound on each other instead of stomping over prior draft changes.
   */
  async getEffectiveStorefront(orgId: string): Promise<Storefront | null> {
    const sf = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    if (!sf) return null;
    return mergeDraftIntoPublished(sf);
  }

  /**
   * Apply a content patch to the storefront's draft. If no storefront exists,
   * creates one (with a default subdomain) and seeds the draft from the patch.
   * If a draft exists, merges this patch on top. If only a published row
   * exists, copies it forward into a draft and applies the patch.
   *
   * Returns the updated row.
   */
  async applyDraftPatch(orgId: string, patch: StorefrontContentPatch): Promise<Storefront> {
    const existing = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    const base: Record<string, unknown> = existing ? draftOrPublishedContent(existing) : {};
    const nextDraft: Record<string, unknown> = { ...base };
    for (const key of STOREFRONT_CONTENT_FIELDS) {
      if (patch[key] !== undefined) nextDraft[key] = patch[key];
    }
    const draftUpdatedAt = new Date();

    if (!existing) {
      return this.prisma.storefront.create({
        data: {
          organizationId: orgId,
          subdomain: orgId,
          draft: nextDraft as Prisma.InputJsonValue,
          draftUpdatedAt,
        },
      });
    }
    return this.prisma.storefront.update({
      where: { organizationId: orgId },
      data: {
        draft: nextDraft as Prisma.InputJsonValue,
        draftUpdatedAt,
      },
    });
  }

  /**
   * Promote the draft onto the published columns and clear it. No-op (returns
   * the current row) if there's no draft.
   */
  async publishDraft(orgId: string): Promise<Storefront> {
    const sf = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    if (!sf) throw new NotFoundException('No storefront to publish');
    const draft = sf.draft as Record<string, unknown> | null;
    if (!draft) return sf;
    const data: Record<string, unknown> = {
      draft: Prisma.JsonNull,
      draftUpdatedAt: null,
    };
    for (const key of STOREFRONT_CONTENT_FIELDS) {
      // Explicitly include even fields that are undefined in the draft — those
      // mean "no change to published" so we skip them.
      if (draft[key] !== undefined) data[key] = draft[key];
    }
    const published = await this.prisma.storefront.update({
      where: { organizationId: orgId },
      data: data as Prisma.StorefrontUpdateInput,
    });
    await this.storefrontCache.invalidateOrg(orgId);
    return published;
  }

  /** Drop any pending draft. Idempotent — returns the row in either case. */
  async discardDraft(orgId: string): Promise<Storefront> {
    const sf = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    if (!sf) throw new NotFoundException('No storefront');
    if (sf.draft === null && sf.draftUpdatedAt === null) return sf;
    return this.prisma.storefront.update({
      where: { organizationId: orgId },
      data: { draft: Prisma.JsonNull, draftUpdatedAt: null },
    });
  }

  /**
   * Fetch the same payload shape as `findByHost` but for a known org, with
   * draft fields merged in and the isLive gate bypassed. Used by the
   * authenticated preview path so the operator can iframe-render their
   * draft even before the storefront is live.
   */
  async getPreviewForOrg(orgId: string) {
    const storefront = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    if (!storefront) return null;
    const merged = mergeDraftIntoPublished(storefront);
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { organizationId: orgId, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!restaurant) return null;

    const [menu, operatingHours, loyaltyProgram] = await Promise.all([
      this.restaurants.getMenuCategories(restaurant.id),
      this.prisma.operatingHour.findMany({
        where: { restaurantId: restaurant.id },
        orderBy: { dayOfWeek: 'asc' },
      }),
      this.prisma.loyaltyProgram.findUnique({
        where: { organizationId: orgId },
        select: { isActive: true },
      }),
    ]);
    const filtered = withResolvedFonts(await this.hideDeadCarouselSlides(merged));
    return {
      storefront: filtered,
      restaurant: {
        ...restaurant,
        taxRatePercent: taxRateForRestaurant(restaurant),
        operatingHours,
        organization: {
          id: orgId,
          loyaltyProgram: loyaltyProgram ?? { isActive: false },
          storefront: filtered,
        },
      },
      menu,
    };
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

/**
 * Return a storefront whose `theme` carries a `resolvedFonts` block — the
 * server's verdict on which of the theme's fonts can actually render, the CDN
 * stylesheets to load, and the `font-family` values to apply. Read-time only;
 * the stored row is untouched. The renderer (storefront-web) consumes this so
 * the font catalog lives in one place — here.
 */
function withResolvedFonts<T extends { theme: unknown }>(sf: T): T {
  const resolvedFonts = resolveThemeFonts(sf.theme);
  const baseTheme = (sf.theme as Record<string, unknown> | null) ?? {};
  const theme = { ...baseTheme, resolvedFonts } as unknown;
  return { ...sf, theme } as T;
}

/**
 * Read the working content from a storefront row: draft fields if present,
 * otherwise the published values. Used both as the seed for the next draft
 * patch and as the merged view returned to the operator dashboard / preview.
 */
function draftOrPublishedContent(sf: Storefront): Record<string, unknown> {
  const draft = (sf.draft as Record<string, unknown> | null) ?? {};
  const out: Record<string, unknown> = {};
  for (const key of STOREFRONT_CONTENT_FIELDS) {
    if (draft[key] !== undefined) {
      out[key] = draft[key];
    } else {
      out[key] = (sf as unknown as Record<string, unknown>)[key];
    }
  }
  return out;
}

/**
 * Return a storefront with draft fields layered on top of published — the
 * shape used by both preview rendering and the agent's GetStorefront. Does
 * NOT touch the DB.
 */
function mergeDraftIntoPublished<T extends Storefront>(sf: T): T {
  const draft = sf.draft as Record<string, unknown> | null;
  if (!draft) return sf;
  const merged = { ...sf } as Record<string, unknown>;
  for (const key of STOREFRONT_CONTENT_FIELDS) {
    if (draft[key] !== undefined) merged[key] = draft[key];
  }
  return merged as T;
}
