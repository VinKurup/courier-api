import { Injectable, Logger } from '@nestjs/common';
import * as cheerio from 'cheerio';

export interface CrawledPage {
  url: string;
  title: string;
  text: string;
  imageUrls: string[];
  /**
   * Compact head HTML snippet — <meta>/<link>/<style>/<title> tags from the
   * homepage's <head>. Only set on the homepage (pages[0]). Forwarded to the
   * LLM so it can infer brand colors and fonts from inline critical CSS,
   * Google Fonts links, theme-color meta tags, etc.
   */
  themeSignals?: string;
}

const PAGE_TIMEOUT_MS = 8000;
const SITEMAP_TIMEOUT_MS = 5000;
const STYLESHEET_TIMEOUT_MS = 5000;
const MAX_PAGES = 12; // homepage + 11 sub-pages
const MAX_CANDIDATES = 200; // hard cap on URLs collected from sitemap before ranking
const MAX_SITEMAP_INDEX_DEPTH = 1; // recurse one level of sitemap-index
const MAX_THEME_SIGNAL_CHARS = 60_000; // cap on combined head HTML + filtered CSS we forward to the LLM
const MAX_EXTERNAL_STYLESHEETS = 6; // homepage usually links 3-5; cap a little above that
const MAX_STYLESHEET_BYTES = 1_500_000; // Squarespace site.css is ~1.2 MB; allow up to ~1.5 MB

/**
 * Hosts whose stylesheets we'll fetch even cross-origin. Restaurants use these
 * CDN-hosted site builders heavily, and the theme tokens live in their CDN
 * CSS (not in the page HTML). Same-origin stylesheets are always fetched.
 */
const STYLESHEET_HOST_ALLOWLIST = new Set([
  'static1.squarespace.com',
  'static2.squarespace.com',
  'static.squarespace.com',
  'images.squarespace-cdn.com',
  'definitions.sqspcdn.com',
  'static.parastorage.com', // Wix
  'cdn.shopify.com',
  'cdn.shopifycdn.com',
  'cdn.toasttab.com',
  'd1nl9wt3qbfdz5.cloudfront.net', // Toast
  'assets.website-files.com', // Webflow
  'cdn.prod.website-files.com',
]);

/**
 * Strong theme signals — declarations specific enough to keep under any
 * selector. Narrow on purpose: each pattern targets a name we'd expect for
 * page-level brand tokens, not component-level overrides like
 * `--tweak-summary-block-read-more-color` (which match a generic `--*color*`
 * regex and would flood the output).
 */
const STRONG_DECL_PATTERNS = [
  // HSL palette vars: --white-hsl, --darkAccent-hsl, --accent-hsl
  /^--[a-zA-Z_-]+-hsl\s*:/i,
  // Page-level color/background tokens used by major CMSes.
  /^--site[A-Za-z_-]*\s*:/i, // --siteBackgroundColor, --site-text-color
  /^--paragraph[A-Za-z_-]*\s*:/i, // --paragraphMediumColor
  /^--heading[A-Za-z_-]*\s*:/i, // --headingColor, --headingFont
  /^--(?:primary|accent|background|text|brand|page)[A-Za-z_-]*\s*:/i,
  // Font tokens — any var with "font" in the name.
  /^--[a-zA-Z_-]*[fF]ont[a-zA-Z_-]*\s*:/i,
  /^font-family\s*:/i,
];

/**
 * Weak theme signals — `color:` and `background-color:` are valuable when
 * they're on a page-level selector (body, html, :root, [data-section-theme])
 * but too noisy when on a utility class. Only kept under SCOPED_SELECTORS.
 */
const SCOPED_DECL_PATTERNS = [
  /^background-color\s*:/i,
  /^background\s*:\s*(?:#|rgb|hsl|var\()/i,
  /^color\s*:/i,
];

const SCOPED_SELECTOR_PATTERNS = [
  /^:root\b/,
  /^html\b/,
  /^body\b/,
  /^\[data-section-theme/,
];


// Used as a *tiebreaker* during ranking, not a filter. We let the extractor
// decide what's actually useful; this just orders candidates so the most
// likely-useful pages survive the MAX_PAGES clamp.
const RELEVANT_PATH_RE = /(about|menu|food|contact|hours|location|visit|reservation|order|story|gallery)/i;

// Pages whose path obviously isn't useful for a storefront. Stripped during
// ranking so they don't crowd out real pages.
const SKIP_PATH_RE = /\/(blog|news|press|careers?|jobs?|privacy|terms|legal|sitemap|cart|checkout|account|login|signin|signup|register)(\/|$)/i;

const ASSET_EXT_RE = /\.(pdf|jpg|jpeg|png|webp|gif|svg|mp4|zip|css|js|xml|ico|woff2?|ttf)$/i;

const USER_AGENT =
  'RunYourTable-Ingestion/1.0 (+https://runyourtable.com; we re-host content for the restaurant who pasted the URL)';

@Injectable()
export class CrawlerService {
  private readonly logger = new Logger(CrawlerService.name);

  /**
   * Crawl a restaurant's existing site. Discovery layers (each falls through
   * silently to the next): sitemap.xml → homepage links → homepage only.
   *
   * Returns up to MAX_PAGES parsed pages. The extractor is responsible for
   * deciding which pages are actually useful and which to ignore — we err on
   * the side of fetching too much rather than too little.
   *
   * Failures on individual pages are swallowed so the caller still gets
   * whatever could be fetched.
   */
  async crawl(rawUrl: string): Promise<CrawledPage[]> {
    const homeUrl = this.normalizeUrl(rawUrl);
    if (!homeUrl) throw new Error('Invalid URL');

    const home = await this.fetchPage(homeUrl);
    if (!home) throw new Error(`Could not fetch ${homeUrl}`);

    const sitemapUrls = await this.fetchSitemapUrls(home.url).catch((err) => {
      this.logger.debug(`Sitemap discovery failed: ${(err as Error).message}`);
      return null;
    });
    const homepageLinks = this.collectHomepageLinks(home.url, home.html);

    const candidatePool =
      sitemapUrls && sitemapUrls.length > 0 ? sitemapUrls : homepageLinks;

    const ranked = this.rankCandidates(home.url, candidatePool);
    const chosen = ranked.slice(0, MAX_PAGES - 1);

    if (sitemapUrls) {
      this.logger.log(
        `Crawl: sitemap yielded ${sitemapUrls.length} URLs, crawling ${chosen.length} after rank/clamp`,
      );
    } else {
      this.logger.log(
        `Crawl: no sitemap, homepage yielded ${homepageLinks.length} links, crawling ${chosen.length} after rank/clamp`,
      );
    }

    const subPages = await Promise.all(
      chosen.map((url) =>
        this.fetchPage(url).catch((err) => {
          this.logger.warn(`Skipping ${url}: ${(err as Error).message}`);
          return null;
        }),
      ),
    );

    const parsed = [home, ...subPages.filter((p): p is FetchedPage => p !== null)].map((p) =>
      this.parse(p),
    );

    // Forward the homepage's <head> content + filtered external stylesheets
    // to the LLM so it can infer brand colors and fonts. Many CMSes (Squarespace,
    // Wix) store the palette only in linked CSS, so the inline <head> alone
    // isn't enough. We fetch the linked stylesheets and keep just the rule
    // blocks that typically carry theme tokens.
    const inlineSignals = this.extractThemeSignals(home.html);
    const externalCss = await this.fetchAndFilterExternalCss(home.url, home.html).catch(
      (err) => {
        this.logger.debug(`External CSS fetch failed: ${(err as Error).message}`);
        return '';
      },
    );
    parsed[0].themeSignals = this.composeThemeSignals(inlineSignals, externalCss);

    return parsed;
  }

  /**
   * Concatenate inline head HTML + filtered external CSS, capped to
   * MAX_THEME_SIGNAL_CHARS. Both sources are useful; we just don't want the
   * combined blob to balloon the LLM call.
   */
  private composeThemeSignals(headHtml: string, externalCss: string): string {
    // External CSS first — for CMS sites it's the only place theme tokens live,
    // so if we have to truncate we'd rather lose tail head HTML than the CSS.
    const parts: string[] = [];
    if (externalCss) {
      parts.push('/* === EXTERNAL STYLESHEETS (filtered to theme rules) === */');
      parts.push(externalCss);
    }
    if (headHtml) {
      parts.push('<!-- HOMEPAGE <head> -->');
      parts.push(headHtml);
    }
    const joined = parts.join('\n');
    return joined.length > MAX_THEME_SIGNAL_CHARS
      ? joined.slice(0, MAX_THEME_SIGNAL_CHARS)
      : joined;
  }

  /**
   * Fetch the homepage's <link rel="stylesheet"> files (same-origin always,
   * cross-origin allowed for common site-builder CDNs), then filter each one
   * down to just the rule blocks where theme tokens typically live. Returns
   * an empty string on total failure.
   */
  private async fetchAndFilterExternalCss(baseUrl: string, html: string): Promise<string> {
    const $ = cheerio.load(html);
    const base = new URL(baseUrl);
    const sheetUrls: string[] = [];

    $('link[rel="stylesheet"][href]').each((_, el) => {
      const href = $(el).attr('href');
      if (!href) return;
      try {
        const abs = new URL(href, baseUrl);
        if (abs.host === base.host || STYLESHEET_HOST_ALLOWLIST.has(abs.host)) {
          sheetUrls.push(abs.toString());
        }
      } catch {
        /* ignore malformed href */
      }
    });

    const toFetch = sheetUrls.slice(0, MAX_EXTERNAL_STYLESHEETS);
    if (toFetch.length === 0) return '';

    const results = await Promise.all(
      toFetch.map((url) =>
        this.fetchStylesheet(url).catch((err) => {
          this.logger.debug(`Skipping stylesheet ${url}: ${(err as Error).message}`);
          return '';
        }),
      ),
    );

    const filtered = results
      .filter(Boolean)
      .map((css) => filterThemeRules(css))
      .filter(Boolean)
      .join('\n');
    this.logger.log(
      `Theme: fetched ${results.filter(Boolean).length}/${toFetch.length} stylesheets, kept ${filtered.length} chars of theme-relevant rules`,
    );
    return filtered;
  }

  private async fetchStylesheet(url: string): Promise<string> {
    const res = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/css' },
      signal: AbortSignal.timeout(STYLESHEET_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!res.ok) return '';
    const text = await res.text();
    if (text.length > MAX_STYLESHEET_BYTES) return text.slice(0, MAX_STYLESHEET_BYTES);
    return text;
  }

  /**
   * Pull the parts of <head> that carry theme signals: <meta name="theme-color">,
   * <link rel="stylesheet">, <link rel="icon">, <style>, plus the body's class
   * and inline style if present.
   */
  private extractThemeSignals(html: string): string {
    const $ = cheerio.load(html);
    const parts: string[] = [];

    $('head meta[name="theme-color"], head meta[property="og:theme"]').each((_, el) => {
      parts.push($.html(el));
    });
    $('head link[rel="stylesheet"], head link[rel="icon"], head link[rel="preload"][as="font"]').each(
      (_, el) => {
        parts.push($.html(el));
      },
    );
    $('head style').each((_, el) => {
      parts.push($.html(el));
    });
    const body = $('body').first();
    const bodyClass = body.attr('class');
    const bodyStyle = body.attr('style');
    if (bodyClass || bodyStyle) {
      parts.push(
        `<body${bodyClass ? ` class="${bodyClass}"` : ''}${bodyStyle ? ` style="${bodyStyle}"` : ''}>`,
      );
    }

    return parts.join('\n');
  }

  private normalizeUrl(input: string): string | null {
    try {
      const trimmed = input.trim();
      const withProto = /^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
      const u = new URL(withProto);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      return u.toString();
    } catch {
      return null;
    }
  }

  private async fetchPage(url: string): Promise<FetchedPage | null> {
    const res = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.includes('html')) return null;
    const html = await res.text();
    return { url: res.url || url, html };
  }

  /**
   * Try robots.txt first (for any `Sitemap:` directives), then the well-known
   * sitemap paths. Returns absolute URLs of same-host HTML pages, capped at
   * MAX_CANDIDATES. Returns null if no sitemap could be found.
   */
  private async fetchSitemapUrls(homeUrl: string): Promise<string[] | null> {
    const home = new URL(homeUrl);
    const sitemapCandidates = new Set<string>();

    // 1. Sitemap references in robots.txt.
    const robotsUrl = new URL('/robots.txt', home.origin).toString();
    const robotsBody = await this.fetchText(robotsUrl).catch(() => null);
    if (robotsBody) {
      const re = /^\s*Sitemap:\s*(\S+)\s*$/gim;
      let m: RegExpExecArray | null;
      while ((m = re.exec(robotsBody)) !== null) {
        try {
          sitemapCandidates.add(new URL(m[1], home.origin).toString());
        } catch {
          /* ignore */
        }
      }
    }

    // 2. Well-known paths if robots.txt yielded nothing.
    if (sitemapCandidates.size === 0) {
      sitemapCandidates.add(new URL('/sitemap.xml', home.origin).toString());
      sitemapCandidates.add(new URL('/sitemap_index.xml', home.origin).toString());
    }

    const urls = new Set<string>();
    for (const sitemapUrl of sitemapCandidates) {
      const collected = await this.collectSitemap(sitemapUrl, 0, home.host).catch(() => []);
      for (const u of collected) {
        urls.add(u);
        if (urls.size >= MAX_CANDIDATES) break;
      }
      if (urls.size >= MAX_CANDIDATES) break;
    }

    if (urls.size === 0) return null;
    return [...urls];
  }

  /**
   * Fetch + parse a single sitemap. Handles both urlset (page URLs) and
   * sitemapindex (pointers to nested sitemaps). Recurses up to
   * MAX_SITEMAP_INDEX_DEPTH levels for sitemapindex documents.
   */
  private async collectSitemap(
    sitemapUrl: string,
    depth: number,
    host: string,
  ): Promise<string[]> {
    if (depth > MAX_SITEMAP_INDEX_DEPTH) return [];
    const body = await this.fetchText(sitemapUrl).catch(() => null);
    if (!body) return [];

    const $ = cheerio.load(body, { xmlMode: true });

    // sitemapindex → recurse.
    const nestedSitemaps: string[] = [];
    $('sitemap > loc').each((_, el) => {
      const u = $(el).text().trim();
      if (u) nestedSitemaps.push(u);
    });
    if (nestedSitemaps.length > 0) {
      const out: string[] = [];
      for (const nested of nestedSitemaps) {
        const inner = await this.collectSitemap(nested, depth + 1, host).catch(() => []);
        out.push(...inner);
        if (out.length >= MAX_CANDIDATES) break;
      }
      return out;
    }

    // urlset → collect <url><loc>.
    const urls: string[] = [];
    $('url > loc').each((_, el) => {
      const raw = $(el).text().trim();
      if (!raw) return;
      try {
        const abs = new URL(raw);
        if (abs.host !== host) return;
        if (ASSET_EXT_RE.test(abs.pathname)) return;
        abs.search = '';
        abs.hash = '';
        urls.push(abs.toString());
      } catch {
        /* ignore */
      }
    });
    return urls;
  }

  private async fetchText(url: string): Promise<string | null> {
    const res = await fetch(url, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(SITEMAP_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!res.ok) return null;
    return res.text();
  }

  /**
   * Same-host anchor extraction. No scoring filter — every reachable link is a
   * candidate, ranking happens later.
   */
  private collectHomepageLinks(baseUrl: string, html: string): string[] {
    const $ = cheerio.load(html);
    const base = new URL(baseUrl);
    const out = new Set<string>();

    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      if (!href) return;
      let abs: URL;
      try {
        abs = new URL(href, baseUrl);
      } catch {
        return;
      }
      if (abs.host !== base.host) return;
      if (abs.pathname === '/' || abs.pathname === '') return;
      if (ASSET_EXT_RE.test(abs.pathname)) return;
      abs.search = '';
      abs.hash = '';
      out.add(abs.toString());
    });

    return [...out];
  }

  /**
   * Rank discovery candidates so the most likely-useful pages survive the
   * MAX_PAGES clamp. Sort key (ascending):
   *   - skip-pathed pages last
   *   - shallower paths first (fewer "/" segments)
   *   - relevant-path-matched pages first (tiebreaker)
   *   - lexicographic (stable tiebreak)
   */
  private rankCandidates(baseUrl: string, urls: string[]): string[] {
    const base = new URL(baseUrl);
    const scored = urls
      .map((u) => {
        let url: URL;
        try {
          url = new URL(u);
        } catch {
          return null;
        }
        if (url.host !== base.host) return null;
        if (url.pathname === '/' || url.pathname === '') return null;
        const segments = url.pathname.split('/').filter(Boolean).length;
        const skip = SKIP_PATH_RE.test(url.pathname) ? 1 : 0;
        const relevant = RELEVANT_PATH_RE.test(url.pathname) ? 0 : 1;
        return { url: u, skip, segments, relevant };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    scored.sort((a, b) => {
      if (a.skip !== b.skip) return a.skip - b.skip;
      if (a.relevant !== b.relevant) return a.relevant - b.relevant;
      if (a.segments !== b.segments) return a.segments - b.segments;
      return a.url.localeCompare(b.url);
    });
    return scored.map((s) => s.url);
  }

  private parse(p: FetchedPage): CrawledPage {
    const $ = cheerio.load(p.html);

    // Collect images BEFORE stripping <noscript>/<svg> — lazy-loaded sites
    // (Squarespace, Wix, etc.) put image URLs in data-* attributes and
    // <noscript> often carries the no-JS fallback <img src> as well.
    const imageUrls = collectImageUrls($, p.url);

    // Strip non-content noise so the LLM sees real copy. This happens AFTER
    // image collection so we don't lose <noscript> images.
    $('script, style, noscript, svg').remove();

    const title = ($('title').first().text() || '').trim();

    // Concatenate visible text in DOM order; collapse whitespace. No per-page
    // truncation here — the extractor enforces a TOTAL content budget across
    // all pages, which preserves long menus on menu-heavy pages.
    const text = $('body').text().replace(/\s+/g, ' ').trim();

    return {
      url: p.url,
      title,
      text,
      imageUrls: imageUrls.slice(0, 60),
    };
  }
}

// ============ Helpers ============

/**
 * Walk a CSS stylesheet rule-by-rule and keep only the theme-relevant
 * declarations from each block. A block survives if its body has any
 * declaration matching THEME_DECLARATION_PATTERNS. This is more aggressive
 * than a selector-only filter — a giant :root block with 200 unrelated
 * declarations shrinks to just its palette + font declarations.
 *
 * Uses a brace-counter to walk the CSS without a full parser. @-rule bodies
 * are conservatively dropped — theme tokens live at the top level on the
 * CMSes we target.
 */
function filterThemeRules(css: string): string {
  if (!css) return '';
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const kept: string[] = [];

  let i = 0;
  while (i < stripped.length) {
    const braceIdx = stripped.indexOf('{', i);
    if (braceIdx === -1) break;
    const selector = stripped.slice(i, braceIdx).trim();
    let depth = 1;
    let j = braceIdx + 1;
    while (j < stripped.length && depth > 0) {
      const ch = stripped[j];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      if (depth === 0) break;
      j++;
    }
    if (depth !== 0) break;
    const body = stripped.slice(braceIdx + 1, j);

    if (selector && !selector.startsWith('@')) {
      const filteredBody = filterThemeDeclarations(selector, body);
      if (filteredBody) {
        kept.push(`${selector} { ${filteredBody} }`);
      }
    }
    i = j + 1;
  }
  return kept.join('\n');
}

/**
 * Return the theme-relevant declarations from a rule body, joined back into
 * a CSS-shaped string. Returns empty string if nothing matched.
 *
 * Two-tier signal: STRONG patterns (palette CSS vars, font-family) are kept
 * under any selector. SCOPED patterns (`color:`, `background-color:`) are
 * only kept when the selector is a page-level container (body, html, :root,
 * [data-section-theme=...]) — otherwise they flood the output with utility
 * classes that have nothing to do with the brand.
 *
 * Uses a naive semicolon split (CSS values don't contain semicolons outside
 * of url(...), which is fine for color/font declarations).
 */
function filterThemeDeclarations(selector: string, body: string): string {
  if (!body.trim()) return '';
  const scoped = isScopedSelector(selector);
  const declarations = body
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean);
  const kept: string[] = [];
  for (const d of declarations) {
    if (STRONG_DECL_PATTERNS.some((re) => re.test(d))) {
      kept.push(d);
      continue;
    }
    if (scoped && SCOPED_DECL_PATTERNS.some((re) => re.test(d))) {
      kept.push(d);
    }
  }
  return kept.length > 0 ? kept.join('; ') + ';' : '';
}

function isScopedSelector(selector: string): boolean {
  for (const part of selector.split(',')) {
    const p = part.trim();
    if (SCOPED_SELECTOR_PATTERNS.some((re) => re.test(p))) return true;
  }
  return false;
}


/**
 * Common lazy-load image attributes used across CMSes and frameworks.
 * `src` is the standard fallback; the others are how Squarespace, Wix,
 * Wordpress plugins, etc. ship lazy-loaded images.
 */
const LAZY_IMAGE_ATTRS = [
  'src',
  'data-src',
  'data-image',
  'data-original',
  'data-lazy-src',
  'data-fallback-image',
] as const;

const SRCSET_ATTRS = ['srcset', 'data-srcset', 'data-lazy-srcset'] as const;

/**
 * Pull every image URL we can find from the page. Walks <img>, <picture><source>,
 * srcset attributes, and og:image meta. Resolves relative URLs against baseUrl.
 * Returns absolute URLs, deduped, in DOM order. Caller decides how many to keep.
 *
 * Robustness goals:
 *   - Catch eager-loaded <img src> (the obvious case).
 *   - Catch lazy-loaded images (most restaurant CMS sites use these).
 *   - Catch responsive image variants via srcset/data-srcset.
 *   - Pull <picture><source srcset> too.
 *   - Include the og:image meta as a likely hero candidate.
 *   - Skip data: URIs (inline base64 SVG icons, tracking pixels).
 */
function collectImageUrls(
  $: cheerio.CheerioAPI,
  baseUrl: string,
): string[] {
  const out = new Set<string>();

  const addCandidate = (raw: string | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('data:')) return;
    try {
      out.add(new URL(trimmed, baseUrl).toString());
    } catch {
      /* ignore malformed URL */
    }
  };

  // <img> tags — check every lazy-load attribute we know about. A single
  // <img> can have both src (placeholder) and data-src (real image); collect
  // both, the dedup at the end takes care of overlap.
  $('img').each((_, el) => {
    for (const attr of LAZY_IMAGE_ATTRS) {
      addCandidate($(el).attr(attr));
    }
    for (const attr of SRCSET_ATTRS) {
      for (const url of parseSrcset($(el).attr(attr))) addCandidate(url);
    }
  });

  // <picture><source srcset="..."> — responsive image variants.
  $('picture source').each((_, el) => {
    for (const attr of SRCSET_ATTRS) {
      for (const url of parseSrcset($(el).attr(attr))) addCandidate(url);
    }
  });

  // og:image — usually a clean hero candidate.
  addCandidate($('meta[property="og:image"]').attr('content'));

  return [...out];
}

/**
 * Parse a srcset value like "url1.jpg 1x, url2.jpg 2x" or "url1 320w, url2 640w"
 * into the list of URLs (descriptor-stripped). Tolerant of whitespace and
 * commas inside URL query strings (which is rare but possible).
 */
function parseSrcset(value: string | undefined): string[] {
  if (!value) return [];
  // Standard srcset: comma-separated entries, each "url descriptor". Splitting
  // on /,\s+(?=\S)/ — comma followed by whitespace followed by non-space —
  // avoids splitting on commas inside URL query strings (which would only
  // appear in pathological cases, but the regex covers it).
  return value
    .split(/,\s+(?=\S)/)
    .map((entry) => entry.trim().split(/\s+/)[0])
    .filter((u) => Boolean(u));
}

interface FetchedPage {
  url: string;
  html: string;
}
