import { Injectable, Logger } from '@nestjs/common';
import { CAPABLE_REQUEST } from 'src/agent/composer-model';
import type { CrawledPage } from './crawler.service';

/**
 * Cataloger output: atomic text snippets, an image library, and theme tokens.
 * No pre-composed sections — the dev arranges these in the storefront builder
 * UI; the agent reads from the persisted asset library when adding sections
 * post-onboarding.
 */
export interface ExtractedTextSnippet {
  /** Page this snippet came from. */
  sourceUrl: string;
  /** The actual text, as it appeared on the source site. */
  content: string;
  /**
   * Atomic kind of text. Used by the asset library to filter/group.
   * heading | tagline | paragraph | hours | address
   */
  kind: 'heading' | 'tagline' | 'paragraph' | 'hours' | 'address';
  /** Free-form context: "about", "hero", "story", "press", "footer", etc. */
  contextHint?: string;
}

export interface ExtractedMedia {
  url: string;
  /** Page this image was found on — used for proximity matching when placing into sections. */
  sourceUrl: string;
  altText?: string;
  /**
   * Free-form hint about what the image depicts. Common hints: hero, food,
   * interior, exterior, team, logo, decorative, banner. The mapper uses this
   * to avoid putting logos in the gallery and to prefer relevant images.
   */
  contextHint?: string;
}

export interface ExtractedTheme {
  /** Page background color as #RRGGBB. */
  backgroundColor?: string;
  /** Main brand color (headings, buttons) as #RRGGBB. */
  primaryColor?: string;
  /** Secondary/accent color as #RRGGBB. */
  accentColor?: string;
  /** Main body text color as #RRGGBB. */
  textColor?: string;
  /** Specific heading font family name (e.g. "Playfair Display", not "serif"). */
  headingFont?: string;
  /** Specific body font family name. */
  bodyFont?: string;
}

export interface ExtractedSite {
  brand: { name?: string; tagline?: string };
  contact: { phone?: string; email?: string; address?: string };
  hours?: Array<{ day: string; open: string; close: string }> | { freeform: string };
  social: { instagram?: string; facebook?: string; tiktok?: string };
  textSnippets: ExtractedTextSnippet[];
  media: ExtractedMedia[];
  theme: ExtractedTheme;
  sourceUrls: string[];
}

const EXTRACTION_MODELS = process.env.INGESTION_MODEL
  ? [process.env.INGESTION_MODEL, ...CAPABLE_REQUEST.models]
  : CAPABLE_REQUEST.models;

// Total content budget across ALL pages in the user message (chars, not tokens).
// ~150k chars ≈ 40k tokens. Menu extraction is intentionally out of scope here
// (the menu agent handles that via its own ingestion pipeline) so we can run on
// a much smaller budget than a "scrape everything" extractor would need.
const TOTAL_CONTENT_BUDGET_CHARS = 150_000;
// Floor each page gets before any one page can grow further. Ensures every
// page contributes at least a small amount of context.
const PER_PAGE_FLOOR_CHARS = 3_000;
// Cap on a single page's text contribution. Stops one runaway page from
// devouring the whole budget.
const PER_PAGE_CEILING_CHARS = 60_000;

// Menu-shaped pages are still crawled (for image candidacy) but their text
// is largely irrelevant to storefront extraction — the menu agent owns menu
// content. Cap their text contribution hard.
//
// Detection is content-first (price-pattern density) with a path-pattern
// fallback. Real restaurants use wildly different URL conventions — Volcano
// YEG uses /online-ordering, Saigon Taste uses /appetizers, /dinners,
// /specials, /drinks. Hard-coding every cuisine's category names is a losing
// game, but a page with 5+ "$NN" patterns is almost certainly a price list
// no matter what it's called.
const MENU_SHAPED_PATH_RE =
  /\b(menu|order|food|dishes|drinks?|appetizers?|entrees?|mains?|dinners?|lunch|breakfast|brunch|desserts?|sides?|specials?|beverages?|cocktails?|wines?|beers?|sushi|ramen|pasta|pizza|burgers?|tacos?|noodles?|rolls?|sandwiches?|salads?|soups?|takeout|to-go)\b/i;
const MENU_PRICE_PATTERN_RE = /\$\s?\d{1,3}(\.\d{2})?/g;
const MENU_PRICE_PATTERN_THRESHOLD = 5;
const MENU_PAGE_TEXT_CAP_CHARS = 1_500;

const SYSTEM_PROMPT = `You catalog a restaurant's existing website into a library of reusable assets: text snippets, an image library, and theme tokens. A developer will compose a storefront from this library — DO NOT pre-compose sections, pages, or layouts. Menu items are out of scope (a separate pipeline handles those). Do NOT extract dishes or prices.

Input: visible text from up to ~12 pages (homepage plus pages discovered via sitemap or homepage links). Some pages are irrelevant (blog, press, careers, terms/privacy) — ignore them. Menu and pricing pages appear with their text intentionally truncated to ~1,500 chars; use them only as a source of image URLs.

You will ALSO receive two theme-signal blocks:

  - The homepage's <head> HTML (meta tags, <link rel="stylesheet">, <style> blocks, body class).
  - Filtered external CSS — rule blocks from the site's linked stylesheets that typically carry theme tokens (\`:root\`, \`html\`, \`body\`, \`[data-section-theme=...]\`, \`.color-theme*\`).

Use both to infer the \`theme\` field. CSS custom properties may be in any format — hex (\`#FFD500\`), rgb (\`rgb(255, 213, 0)\`), or HSL components (\`--white-hsl: 30, 100%, 96.47%\` — these are H,S,L values used inside \`hsla(var(--white-hsl), 1)\`). Convert any non-hex value to \`#RRGGBB\` for the output.

Squarespace 7.1 in particular stores its palette as HSL components in variables like \`--white-hsl\`, \`--black-hsl\`, \`--darkAccent-hsl\`, \`--lightAccent-hsl\`, \`--accent-hsl\`. These do NOT map 1:1 to color roles by name — \`--white-hsl\` is just a slot name, not necessarily white. To map them to roles, look at the section-theme role assignments in the CSS:
  - \`--siteBackgroundColor: hsla(var(--X-hsl), 1)\` tells you the page background uses palette role X.
  - \`--headingLargeColor\`, \`--headingMediumColor\`, \`--primaryButtonBackgroundColor\` → these usually map to the primary brand color.
  - \`--paragraphMediumColor\`, \`--paragraphLargeColor\` → these are body text and/or accent text colors.
  - Use the role assignments as ground truth; the palette names alone are not enough.

If the CSS doesn't have explicit role assignments, fall back to color-theory heuristics:
  - Lightest value (high L, low saturation) → background.
  - Most vivid value (high saturation) → primary.
  - Darkest value → text.

Output: a single JSON object. Three core fields:

1. \`textSnippets\` is a flat list of atomic text fragments you noticed on the site. Each snippet has a \`kind\` (one of: heading | tagline | paragraph | hours | address) and the actual content (verbatim from the site, lightly trimmed — NEVER summarize or rewrite). Add an optional \`contextHint\` describing where on the site it came from ("about", "hero", "story", "press", "footer", etc.). Examples:
   - The big H1 on the homepage → { kind: "heading", content: "Authentic Vietnamese cuisine", contextHint: "hero" }
   - A short subtitle under the hero → { kind: "tagline", content: "Family recipes since 1972", contextHint: "hero" }
   - The body paragraph on the about page → { kind: "paragraph", content: "We opened our doors...", contextHint: "about" }
   One snippet per distinct text block. Skip nav links and boilerplate.

2. \`media\` is a library of every meaningful image you noticed, each tagged with the page it came from (\`sourceUrl\`) and a hint about what it depicts (\`contextHint\`, free-form). Common hints: hero, food, interior, exterior, team, logo, decorative, banner.

3. \`theme\` describes the site's visual brand: background color, primary/brand color, accent color, text color, heading font, body font. Look at inline <style> blocks for CSS variables and body{} rules, look at <link rel="stylesheet" href="...fonts.googleapis.com..."> and <link href="...api.fontshare.com..."> for font names (Fontshare uses slugs like "general-sans" — report the human family name, e.g. "General Sans"), look at <meta name="theme-color"> for the brand color. If a CSS rule sets a brand color on .site or body or a top-level container, that's likely the brand. When you can't determine a value, omit the field.

The \`brand\`, \`contact\`, \`hours\`, and \`social\` fields capture structured facts about the restaurant (the dev/agent uses these for sections like hours blocks, footer, contact CTA). These are NOT part of the asset library — they are factual identity data.

Schema:
{
  "brand": { "name": "Restaurant name", "tagline": "Optional short tagline" },
  "contact": { "phone": "...", "email": "...", "address": "..." },
  "hours": [{ "day": "Mon", "open": "11:00", "close": "21:00" }] OR { "freeform": "Daily 11am-9pm" },
  "social": { "instagram": "https://...", "facebook": "https://...", "tiktok": "https://..." },
  "textSnippets": [
    {
      "sourceUrl": "https://example.com/about",
      "kind": "paragraph",
      "content": "We opened our doors in 1972 with a single goal: serve the food our grandmother taught us to make...",
      "contextHint": "about"
    },
    {
      "sourceUrl": "https://example.com/",
      "kind": "heading",
      "content": "Family recipes, served fresh.",
      "contextHint": "hero"
    }
  ],
  "media": [
    {
      "url": "https://cdn.example.com/photos/dining-room.jpg",
      "sourceUrl": "https://example.com/",
      "altText": "Front dining room at dusk",
      "contextHint": "interior"
    }
  ],
  "theme": {
    "backgroundColor": "#FBF26A",
    "primaryColor": "#E8602E",
    "accentColor": "#2A5934",
    "textColor": "#2A2A2A",
    "headingFont": "Bowlby One SC",
    "bodyFont": "Open Sans"
  },
  "sourceUrls": ["pages you actually used"]
}

Rules:
- Output ONLY valid JSON. No markdown fences, no preamble, no commentary.
- If you cannot determine the restaurant's name, set brand.name to "".
- Every image URL must be absolute and must have appeared in the input — do not invent URLs.
- Every textSnippet and every media item MUST carry a sourceUrl matching a page from the input.
- sourceUrls must list ONLY the pages you actually drew content from.
- Be conservative: paste the actual text from the site (lightly trimmed). Do not summarize, rewrite, or fabricate copy.
- DO NOT invent section types, layouts, or arrangements. Just catalog what's there.
- Theme colors must be hex (#RRGGBB). Theme fonts must be specific names (e.g. "Playfair Display"), not generic families ("serif", "sans-serif"). When in doubt, omit the field — the storefront has sensible defaults.`;

// Some providers ignore `response_format: json_object` and wrap output in a
// ```json ... ``` fence. Strip it before parsing. Falls back to slicing
// from the first `{` to the last `}` if the fence isn't standard.
function stripJsonFence(raw: string): string {
  const s = raw.trim();
  const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first !== -1 && last > first) return s.slice(first, last + 1);
  return s;
}

@Injectable()
export class ExtractorService {
  private readonly logger = new Logger(ExtractorService.name);

  /**
   * Single-shot LLM call. Sends the crawled pages as one user message and asks
   * for a JSON-shaped extraction. Validates the response is parseable JSON before
   * returning.
   */
  async extract(pages: CrawledPage[]): Promise<ExtractedSite> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is not configured');

    const userMessage = this.buildUserMessage(pages);

    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        ...CAPABLE_REQUEST,
        models: EXTRACTION_MODELS,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userMessage },
        ],
        // Force JSON-only output where the provider supports it.
        response_format: { type: 'json_object' },
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(120_000),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`OpenRouter ${res.status}: ${text.slice(0, 500)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty extraction response');

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsonFence(content));
    } catch (err) {
      this.logger.warn(`Extraction JSON parse failed: ${(err as Error).message}`);
      throw new Error('Extractor returned invalid JSON');
    }
    return this.normalize(parsed, pages);
  }

  /**
   * Assemble the user message, enforcing a total character budget across all
   * pages. Pages keep their full text when it fits; when total content exceeds
   * TOTAL_CONTENT_BUDGET_CHARS we allocate proportionally:
   *
   *   1. Every page gets a floor of PER_PAGE_FLOOR_CHARS (or its full length).
   *   2. The remaining budget is split among pages that wanted more, weighted
   *      by how much more they wanted. Menu-shaped pages get a 1.5× weight so
   *      long menus aren't truncated mid-list.
   *   3. Each page's contribution is capped at PER_PAGE_CEILING_CHARS.
   */
  private buildUserMessage(pages: CrawledPage[]): string {
    const allocations = this.allocateBudget(pages);
    const lines: string[] = [];

    // Homepage <head> first — this is where theme signals live (style blocks,
    // link tags, theme-color meta). Only pages[0] carries this.
    const themeSignals = pages[0]?.themeSignals;
    if (themeSignals) {
      lines.push('=== HOMEPAGE <head> (for the `theme` field) ===');
      lines.push(themeSignals);
      lines.push('');
    }

    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const limit = allocations[i];
      const text = p.text.length > limit ? p.text.slice(0, limit) : p.text;
      const truncated = p.text.length > limit;
      lines.push(`=== PAGE: ${p.url} ===`);
      if (p.title) lines.push(`TITLE: ${p.title}`);
      if (p.imageUrls.length > 0) {
        lines.push(`IMAGES: ${p.imageUrls.slice(0, 20).join(' | ')}`);
      }
      lines.push('TEXT:');
      lines.push(text);
      if (truncated) {
        lines.push(`[...truncated, ${p.text.length - limit} chars omitted]`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  /**
   * Returns an array of per-page character limits, one per input page, summing
   * to at most TOTAL_CONTENT_BUDGET_CHARS. Exposed for testing.
   *
   * Menu-shaped pages are capped hard at MENU_PAGE_TEXT_CAP_CHARS regardless
   * of demand — we want them in the input for image candidacy but not for
   * their text content (the menu agent handles menu extraction).
   */
  allocateBudget(pages: CrawledPage[]): number[] {
    const n = pages.length;
    if (n === 0) return [];

    const wants = pages.map((p) => {
      const max = this.isMenuShaped(p) ? MENU_PAGE_TEXT_CAP_CHARS : PER_PAGE_CEILING_CHARS;
      return Math.min(p.text.length, max);
    });

    // Quick path: everyone fits.
    const totalWanted = wants.reduce((a, b) => a + b, 0);
    if (totalWanted <= TOTAL_CONTENT_BUDGET_CHARS) return wants;

    // 1. Floor pass.
    const allocations = wants.map((w) => Math.min(w, PER_PAGE_FLOOR_CHARS));
    let spent = allocations.reduce((a, b) => a + b, 0);
    let remaining = TOTAL_CONTENT_BUDGET_CHARS - spent;
    if (remaining <= 0) return allocations;

    // 2. Proportional distribution of remaining budget by remaining demand.
    const demand = pages.map((_, i) => Math.max(0, wants[i] - allocations[i]));
    const totalDemand = demand.reduce((a, b) => a + b, 0);
    if (totalDemand <= 0) return allocations;

    for (let i = 0; i < n; i++) {
      if (demand[i] === 0) continue;
      const share = Math.floor((demand[i] / totalDemand) * remaining);
      const grant = Math.min(share, wants[i] - allocations[i]);
      allocations[i] += grant;
    }
    spent = allocations.reduce((a, b) => a + b, 0);
    remaining = TOTAL_CONTENT_BUDGET_CHARS - spent;

    // 3. Round-robin leftover (from integer rounding or clamping).
    let i = 0;
    while (remaining > 0) {
      let progressed = false;
      for (let k = 0; k < n; k++) {
        const idx = (i + k) % n;
        if (allocations[idx] < wants[idx]) {
          allocations[idx]++;
          remaining--;
          progressed = true;
          if (remaining === 0) break;
        }
      }
      if (!progressed) break;
      i = (i + 1) % n;
    }
    return allocations;
  }

  private isMenuShaped(page: CrawledPage): boolean {
    // Strong signal: price-pattern density. Real menu pages have many "$NN"
    // or "$NN.NN" occurrences; real about/contact/hours pages have ≤1.
    const prices = page.text.match(MENU_PRICE_PATTERN_RE) ?? [];
    if (prices.length >= MENU_PRICE_PATTERN_THRESHOLD) return true;

    // Path fallback: catches menu pages with no inline prices (e.g. "see our
    // menu (PDF)") or sites that link prices via JS. Covers common cuisine
    // categories but is not exhaustive — content density is the real workhorse.
    try {
      const path = new URL(page.url).pathname;
      if (MENU_SHAPED_PATH_RE.test(path)) return true;
    } catch {
      /* ignore */
    }
    if (MENU_SHAPED_PATH_RE.test(page.title)) return true;

    return false;
  }

  /**
   * Defensive normalization — coerce missing/malformed fields into safe
   * defaults so downstream code can rely on the shape without nullchecks.
   * Drops snippets and media entries that lack a sourceUrl.
   */
  private normalize(parsed: unknown, pages: CrawledPage[]): ExtractedSite {
    const obj = (parsed ?? {}) as Record<string, unknown>;
    const brand = (obj.brand as { name?: string; tagline?: string }) ?? {};
    const sourceUrls = Array.isArray(obj.sourceUrls) ? (obj.sourceUrls as string[]) : pages.map((p) => p.url);

    const validSnippetKinds = new Set<ExtractedTextSnippet['kind']>([
      'heading',
      'tagline',
      'paragraph',
      'hours',
      'address',
    ]);
    const rawSnippets = Array.isArray(obj.textSnippets) ? (obj.textSnippets as unknown[]) : [];
    const textSnippets: ExtractedTextSnippet[] = rawSnippets
      .map((raw): ExtractedTextSnippet | null => {
        const s = (raw ?? {}) as Record<string, unknown>;
        const sourceUrl = typeof s.sourceUrl === 'string' ? s.sourceUrl : null;
        const content = typeof s.content === 'string' ? s.content.trim() : '';
        const kindStr = typeof s.kind === 'string' ? s.kind.toLowerCase().trim() : '';
        if (!sourceUrl || !content) return null;
        if (!validSnippetKinds.has(kindStr as ExtractedTextSnippet['kind'])) return null;
        return {
          sourceUrl,
          content,
          kind: kindStr as ExtractedTextSnippet['kind'],
          contextHint: typeof s.contextHint === 'string' ? s.contextHint : undefined,
        };
      })
      .filter((x): x is ExtractedTextSnippet => x !== null);

    const rawMedia = Array.isArray(obj.media) ? (obj.media as unknown[]) : [];
    const seenUrls = new Set<string>();
    const media: ExtractedMedia[] = rawMedia
      .map((raw): ExtractedMedia | null => {
        const m = (raw ?? {}) as Record<string, unknown>;
        const url = typeof m.url === 'string' ? m.url : null;
        const sourceUrl = typeof m.sourceUrl === 'string' ? m.sourceUrl : null;
        if (!url || !sourceUrl) return null;
        if (seenUrls.has(url)) return null;
        seenUrls.add(url);
        return {
          url,
          sourceUrl,
          altText: typeof m.altText === 'string' ? m.altText : undefined,
          contextHint: typeof m.contextHint === 'string' ? m.contextHint : undefined,
        };
      })
      .filter((x): x is ExtractedMedia => x !== null);

    const rawTheme = (obj.theme as Record<string, unknown> | undefined) ?? {};
    const theme: ExtractedTheme = {
      backgroundColor: normalizeHex(rawTheme.backgroundColor),
      primaryColor: normalizeHex(rawTheme.primaryColor),
      accentColor: normalizeHex(rawTheme.accentColor),
      textColor: normalizeHex(rawTheme.textColor),
      headingFont: normalizeFontName(rawTheme.headingFont),
      bodyFont: normalizeFontName(rawTheme.bodyFont),
    };

    return {
      brand: { name: brand.name?.trim() || '', tagline: brand.tagline },
      hours: obj.hours as ExtractedSite['hours'],
      contact: (obj.contact as ExtractedSite['contact']) ?? {},
      social: (obj.social as ExtractedSite['social']) ?? {},
      textSnippets,
      media,
      theme,
      sourceUrls,
    };
  }
}

// ============ Defensive normalization helpers ============

function normalizeHex(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim();
  // Accept #RGB, #RRGGBB, expand #RGB → #RRGGBB. Reject anything else.
  if (/^#[0-9a-f]{3}$/i.test(v)) {
    return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toUpperCase();
  }
  if (/^#[0-9a-f]{6}$/i.test(v)) return v.toUpperCase();
  return undefined;
}

function normalizeFontName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!v) return undefined;
  // Skip generic families even if the LLM ignores the prompt rule.
  if (/^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-(?:serif|sans-serif|monospace|rounded))$/i.test(v)) {
    return undefined;
  }
  return v;
}
