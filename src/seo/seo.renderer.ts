/**
 * Pure functions that turn storefront data into SEO artifacts: HTML <head>
 * fragments, robots.txt, and sitemaps. No DB, no I/O — easy to unit test.
 *
 * The HTML output is injected into storefront-web's index.html at the
 * `<!-- SEO_HEAD -->` marker so social-card scrapers and search engines see
 * meta tags + JSON-LD without waiting for client-side hydration.
 */

import type { DayOfWeek } from 'src/generated/prisma/client';

export interface SeoRestaurant {
  name: string;
  address: string;
  address2: string | null;
  city: string;
  province: string;
  postalCode: string;
  country: string;
  lat: number;
  lng: number;
  phone: string;
  email: string | null;
  acceptsReservations: boolean;
}

export interface SeoStorefront {
  seoTitle: string | null;
  seoDescription: string | null;
  faviconUrl: string | null;
  theme: unknown;
  // Resolved hero image for the home page, sourced from the first hero/banner
  // section (see heroImageFromSections). Drives the LCP preload + og:image.
  // Null when no hero section has an image; the renderer falls back to theme.
  heroImageUrl?: string | null;
}

export interface SeoMenuItem {
  name: string;
  description: string | null;
  priceInCents: number;
  imageUrl: string | null;
}

export interface SeoMenuCategoryItem {
  item: SeoMenuItem;
}

export interface SeoMenuCategory {
  name: string;
  description: string | null;
  items: SeoMenuCategoryItem[];
}

export interface SeoOperatingHour {
  dayOfWeek: DayOfWeek;
  openTime: string;
  closeTime: string;
}

export interface SeoPayload {
  storefront: SeoStorefront;
  restaurant: SeoRestaurant;
  menu: SeoMenuCategory[];
  operatingHours: SeoOperatingHour[];
}

export type SeoRoute = 'home' | 'menu' | 'book';

const DAY_CODE: Record<DayOfWeek, string> = {
  MONDAY: 'Mo',
  TUESDAY: 'Tu',
  WEDNESDAY: 'We',
  THURSDAY: 'Th',
  FRIDAY: 'Fr',
  SATURDAY: 'Sa',
  SUNDAY: 'Su',
};

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * JSON-LD is embedded inside <script> so we only need to neutralize the
 * sequences that would let an attacker break out of the script tag.
 */
function escapeJsonLd(json: string): string {
  return json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function heroImageFromTheme(theme: unknown): string | null {
  if (!theme || typeof theme !== 'object') return null;
  const t = theme as Record<string, unknown>;
  const hero = t.heroImageUrl;
  return typeof hero === 'string' && hero.length > 0 ? hero : null;
}

// Section type → the prop key that holds its above-the-fold image. The page's
// LCP element is the first of these to appear, so we scan top-down and take
// the first match. Mirrors storefront-web's SectionRenderer mapping.
const HERO_IMAGE_PROP_BY_TYPE: Record<string, string> = {
  hero: 'backgroundImage',
  split_hero: 'image',
  full_bleed_banner: 'image',
};

/**
 * Pull the hero image URL out of a storefront's sections array — the first
 * hero/banner section that actually has an image. Returns null if there's no
 * such section (caller falls back to theme.heroImageUrl). Tolerant of the
 * loosely-typed JSON shape: anything unexpected is skipped, not thrown.
 */
export function heroImageFromSections(sections: unknown): string | null {
  if (!Array.isArray(sections)) return null;
  for (const section of sections) {
    if (!section || typeof section !== 'object') continue;
    const { type, props } = section as { type?: unknown; props?: unknown };
    const key = typeof type === 'string' ? HERO_IMAGE_PROP_BY_TYPE[type] : undefined;
    if (!key || !props || typeof props !== 'object') continue;
    const url = (props as Record<string, unknown>)[key];
    if (typeof url === 'string' && url.length > 0) return url;
  }
  return null;
}

/**
 * Compact OpeningHoursSpecification — collapse identical day windows so
 * "MON-FRI 09:00-22:00" becomes one entry instead of five.
 */
function openingHoursSpec(hours: SeoOperatingHour[]): unknown[] {
  if (hours.length === 0) return [];
  const groups = new Map<string, { open: string; close: string; days: DayOfWeek[] }>();
  for (const h of hours) {
    const key = `${h.openTime}-${h.closeTime}`;
    const existing = groups.get(key);
    if (existing) existing.days.push(h.dayOfWeek);
    else groups.set(key, { open: h.openTime, close: h.closeTime, days: [h.dayOfWeek] });
  }
  return [...groups.values()].map((g) => ({
    '@type': 'OpeningHoursSpecification',
    dayOfWeek: g.days.map((d) => DAY_CODE[d]),
    opens: g.open,
    closes: g.close,
  }));
}

function restaurantSchema(payload: SeoPayload, canonicalUrl: string, image: string | null): Record<string, unknown> {
  const { restaurant, operatingHours } = payload;
  const streetAddress = restaurant.address2 ? `${restaurant.address}, ${restaurant.address2}` : restaurant.address;
  const schema: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Restaurant',
    name: restaurant.name,
    url: canonicalUrl,
    telephone: restaurant.phone,
    address: {
      '@type': 'PostalAddress',
      streetAddress,
      addressLocality: restaurant.city,
      addressRegion: restaurant.province,
      postalCode: restaurant.postalCode,
      addressCountry: restaurant.country,
    },
    geo: {
      '@type': 'GeoCoordinates',
      latitude: restaurant.lat,
      longitude: restaurant.lng,
    },
  };
  if (restaurant.email) schema.email = restaurant.email;
  if (image) schema.image = image;
  const hours = openingHoursSpec(operatingHours);
  if (hours.length > 0) schema.openingHoursSpecification = hours;
  if (restaurant.acceptsReservations) schema.acceptsReservations = 'True';
  return schema;
}

function menuSchema(payload: SeoPayload, menuUrl: string): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'Menu',
    url: menuUrl,
    hasMenuSection: payload.menu.map((section) => ({
      '@type': 'MenuSection',
      name: section.name,
      ...(section.description ? { description: section.description } : {}),
      hasMenuItem: section.items.map((ci) => {
        const item: Record<string, unknown> = {
          '@type': 'MenuItem',
          name: ci.item.name,
          offers: {
            '@type': 'Offer',
            price: (ci.item.priceInCents / 100).toFixed(2),
            priceCurrency: 'CAD',
          },
        };
        if (ci.item.description) item.description = ci.item.description;
        if (ci.item.imageUrl) item.image = ci.item.imageUrl;
        return item;
      }),
    })),
  };
}

function breadcrumbSchema(canonicalUrl: string, route: SeoRoute, restaurantName: string): Record<string, unknown> {
  const home = new URL('/', canonicalUrl).toString();
  const items: Array<{ '@type': string; position: number; name: string; item: string }> = [
    { '@type': 'ListItem', position: 1, name: restaurantName, item: home },
  ];
  if (route === 'menu') {
    items.push({ '@type': 'ListItem', position: 2, name: 'Menu', item: new URL('/menu', canonicalUrl).toString() });
  } else if (route === 'book') {
    items.push({
      '@type': 'ListItem',
      position: 2,
      name: 'Reserve a Table',
      item: new URL('/book', canonicalUrl).toString(),
    });
  }
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items,
  };
}

interface RenderHeadInput {
  payload: SeoPayload;
  route: SeoRoute;
  canonicalUrl: string;
}

/**
 * Render the full <head> fragment for a storefront route — title, meta tags,
 * canonical link, favicon, and JSON-LD. Returned as a string ready to splice
 * into the SPA's index.html at the SEO_HEAD marker.
 */
export function renderSeoHead({ payload, route, canonicalUrl }: RenderHeadInput): string {
  const { storefront, restaurant, menu } = payload;
  const title = storefront.seoTitle ?? restaurant.name;
  const routeTitle =
    route === 'menu' ? `Order Online — ${title}` : route === 'book' ? `Reserve a Table — ${title}` : title;
  const description =
    storefront.seoDescription ?? `Order from ${restaurant.name} in ${restaurant.city}, ${restaurant.province}.`;
  const image = storefront.heroImageUrl ?? heroImageFromTheme(storefront.theme);
  const favicon = storefront.faviconUrl;

  const lines: string[] = [
    `<title>${escapeHtml(routeTitle)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}" />`,
    `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`,
  ];
  if (favicon) lines.push(`<link rel="icon" href="${escapeHtml(favicon)}" />`);

  // Preload the home hero so the browser starts fetching it during HTML parse,
  // in parallel with the JS bundle + the by-host API call — instead of only
  // after React boots and renders the <img>. This is the LCP lever for the SPA.
  // Home only: other routes don't lead with this image.
  if (route === 'home' && image) {
    lines.push(`<link rel="preload" as="image" href="${escapeHtml(image)}" fetchpriority="high" />`);
  }

  lines.push(
    `<meta property="og:type" content="restaurant.restaurant" />`,
    `<meta property="og:title" content="${escapeHtml(routeTitle)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
    `<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`,
    `<meta property="og:site_name" content="${escapeHtml(restaurant.name)}" />`,
  );
  if (image) lines.push(`<meta property="og:image" content="${escapeHtml(image)}" />`);

  lines.push(
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${escapeHtml(routeTitle)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
  );
  if (image) lines.push(`<meta name="twitter:image" content="${escapeHtml(image)}" />`);

  const schemas: unknown[] = [
    restaurantSchema(payload, canonicalUrl, image),
    breadcrumbSchema(canonicalUrl, route, restaurant.name),
  ];
  if (route === 'menu' && menu.length > 0) {
    schemas.push(menuSchema(payload, canonicalUrl));
  }
  for (const schema of schemas) {
    lines.push(`<script type="application/ld+json">${escapeJsonLd(JSON.stringify(schema))}</script>`);
  }

  return lines.join('\n    ');
}

// ────────────────────────────────────────────────────────────────────────
// Robots.txt
// ────────────────────────────────────────────────────────────────────────

interface RobotsInput {
  baseUrl: string;
  isTenantHost: boolean;
}

/**
 * Per-host robots.txt. Tenant hosts get a generous Allow with auth paths
 * blocked. Non-tenant API hosts get a hard Disallow so search engines don't
 * crawl JSON endpoints.
 */
export function renderRobotsTxt({ baseUrl, isTenantHost }: RobotsInput): string {
  if (!isTenantHost) {
    return ['User-agent: *', 'Disallow: /', ''].join('\n');
  }
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /sign-in',
    'Disallow: /account',
    'Disallow: /preview',
    'Disallow: /checkout',
    '',
    `Sitemap: ${baseUrl}/sitemap.xml`,
    '',
  ].join('\n');
}

// ────────────────────────────────────────────────────────────────────────
// Sitemaps
// ────────────────────────────────────────────────────────────────────────

interface SitemapEntry {
  loc: string;
  lastmod?: Date | null;
  changefreq?: 'daily' | 'weekly' | 'monthly';
  priority?: number;
}

function urlElement(entry: SitemapEntry): string {
  const parts = [`    <loc>${escapeXml(entry.loc)}</loc>`];
  if (entry.lastmod) parts.push(`    <lastmod>${entry.lastmod.toISOString().slice(0, 10)}</lastmod>`);
  if (entry.changefreq) parts.push(`    <changefreq>${entry.changefreq}</changefreq>`);
  if (entry.priority != null) parts.push(`    <priority>${entry.priority.toFixed(1)}</priority>`);
  return `  <url>\n${parts.join('\n')}\n  </url>`;
}

interface SitemapInput {
  baseUrl: string;
  acceptsReservations: boolean;
  lastmod: Date | null;
}

/**
 * Per-tenant sitemap covering the indexable routes (storefront home, menu,
 * optionally reservations). Auth/account routes are blocked via robots.txt.
 */
export function renderSitemapXml({ baseUrl, acceptsReservations, lastmod }: SitemapInput): string {
  const entries: SitemapEntry[] = [
    { loc: `${baseUrl}/`, lastmod, changefreq: 'weekly', priority: 1.0 },
    { loc: `${baseUrl}/menu`, lastmod, changefreq: 'weekly', priority: 0.9 },
  ];
  if (acceptsReservations) {
    entries.push({ loc: `${baseUrl}/book`, lastmod, changefreq: 'monthly', priority: 0.7 });
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map(urlElement).join('\n')}
</urlset>
`;
}

export interface SitemapIndexEntry {
  loc: string; // full URL to the storefront's sitemap.xml
  lastmod: Date | null;
}

/**
 * Master sitemap-index listing every live tenant's sitemap. Submitted to
 * Google Search Console (or referenced from the marketing-site robots.txt)
 * to bootstrap crawler discovery of new restaurants.
 */
export function renderSitemapIndex(entries: SitemapIndexEntry[]): string {
  const items = entries
    .map((e) => {
      const parts = [`    <loc>${escapeXml(e.loc)}</loc>`];
      if (e.lastmod) parts.push(`    <lastmod>${e.lastmod.toISOString().slice(0, 10)}</lastmod>`);
      return `  <sitemap>\n${parts.join('\n')}\n  </sitemap>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items}
</sitemapindex>
`;
}

// ────────────────────────────────────────────────────────────────────────
// HTML injection
// ────────────────────────────────────────────────────────────────────────

export const SEO_HEAD_MARKER = '<!-- SEO_HEAD -->';

/**
 * Splice the rendered head fragment into the SPA shell. Idempotent: callers
 * pass the original index.html each time (we cache the shell on disk read,
 * not the result of injection — keeps storefronts independent).
 */
export function injectSeoHead(indexHtml: string, headFragment: string): string {
  if (!indexHtml.includes(SEO_HEAD_MARKER)) {
    return indexHtml.replace('</head>', `    ${headFragment}\n  </head>`);
  }
  return indexHtml.replace(SEO_HEAD_MARKER, headFragment);
}
