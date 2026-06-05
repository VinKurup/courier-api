/**
 * Canonical font catalog — the single source of truth for which fonts the
 * platform can actually render. Lives in the API so all three consumers agree:
 *
 *   - the storefront renderer (storefront-web) loads the CDN stylesheets and
 *     applies the resolved `font-family` we hand it,
 *   - the operator builder (courier-web) shows the available palette and warns
 *     when a stored font isn't renderable,
 *   - the storefront agent picks fonts from this same set.
 *
 * A storefront's theme can carry ANY font name — the ingestion pipeline
 * forwards whatever it extracted from the source site (paid Adobe Fonts like
 * "omnes-pro", system fonts like "Helvetica Neue"). At serve time we resolve
 * the stored name against this catalog:
 *
 *   - match  → we know the source (Google / Fontshare), build the right CDN
 *     stylesheet URL, and return a real `font-family` value.
 *   - no match → `renderable: false`. The renderer falls back to the platform
 *     default AND the builder tells the operator their font isn't available
 *     (rather than silently pretending it rendered).
 *
 * Two CDNs, two URL formats:
 *   - Google:    https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;500;600;700&display=swap
 *   - Fontshare: https://api.fontshare.com/v2/css?f[]=general-sans@400,500,600,700&display=swap
 *
 * Fontshare is free, self-hostable, and commercial-use OK — added to give
 * restaurants design-forward serifs and grotesques that Google's library lacks.
 * Maintenance: not exhaustive. Adding a font is a one-line change.
 */

export type FontSource = 'google' | 'fontshare';
export type FontCategory = 'sans' | 'serif' | 'display' | 'script' | 'mono';

export interface FontEntry {
  family: string;
  source: FontSource;
  category: FontCategory;
  /** Fontshare CDN slug (e.g. "general-sans"). Google fonts key off `family`. */
  slug?: string;
}

/** Generic CSS fallback shown while the webfont loads (and the end of the chain). */
const CATEGORY_FALLBACK: Record<FontCategory, string> = {
  sans: 'sans-serif',
  serif: 'serif',
  display: 'sans-serif',
  script: 'cursive',
  mono: 'monospace',
};

const GOOGLE_SANS = [
  'Roboto',
  'Open Sans',
  'Lato',
  'Montserrat',
  'Source Sans 3',
  'Source Sans Pro',
  'Oswald',
  'Raleway',
  'PT Sans',
  'Roboto Condensed',
  'Ubuntu',
  'Noto Sans',
  'Inter',
  'Poppins',
  'Mukta',
  'Nunito',
  'Nunito Sans',
  'Work Sans',
  'Hind',
  'Mulish',
  'Karla',
  'Quicksand',
  'Rubik',
  'Dosis',
  'Barlow',
  'Manrope',
  'DM Sans',
  'IBM Plex Sans',
  'Public Sans',
  'Heebo',
  'Asap',
  'Catamaran',
  'Cabin',
  'Fira Sans',
  'Titillium Web',
  'Exo',
  'Exo 2',
  'Saira',
  'Saira Condensed',
  'Maven Pro',
  'Encode Sans',
  'Be Vietnam Pro',
  'Lexend',
  'Outfit',
  'Plus Jakarta Sans',
  'Onest',
  'Geist',
  'Sora',
];

const GOOGLE_SERIF = [
  'Playfair Display',
  'Merriweather',
  'Lora',
  'PT Serif',
  'Source Serif 4',
  'Source Serif Pro',
  'Noto Serif',
  'Crimson Text',
  'Crimson Pro',
  'Libre Baskerville',
  'EB Garamond',
  'Domine',
  'Bitter',
  'Cormorant Garamond',
  'Cormorant',
  'Cardo',
  'Bree Serif',
  'DM Serif Display',
  'DM Serif Text',
  'Vollkorn',
  'Libre Caslon Text',
  'Libre Caslon Display',
  'Spectral',
  'Old Standard TT',
  'Cinzel',
  'Fraunces',
];

const GOOGLE_DISPLAY = [
  'Bebas Neue',
  'Anton',
  'Russo One',
  'Sigmar One',
  'Bowlby One',
  'Bowlby One SC',
  'Comfortaa',
  'Permanent Marker',
  'Pacifico',
  'Lobster',
  'Lobster Two',
  'Special Elite',
  'Press Start 2P',
  'Fjalla One',
  'Archivo Black',
  'Archivo Narrow',
  'Archivo',
  'Yanone Kaffeesatz',
  'Patua One',
  'Righteous',
  'Black Ops One',
  'Concert One',
  'Modak',
  'Chivo',
  'Abril Fatface',
  'Alfa Slab One',
  'Bangers',
  'Fredoka',
  'Fredoka One',
  'Lilita One',
  'Luckiest Guy',
  'Staatliches',
  'Squada One',
  'Krona One',
  'Limelight',
  'Mate SC',
  'Sansita',
  'Sancreek',
  'Unica One',
];

const GOOGLE_SCRIPT = [
  'Dancing Script',
  'Great Vibes',
  'Sacramento',
  'Satisfy',
  'Kalam',
  'Indie Flower',
  'Shadows Into Light',
  'Patrick Hand',
  'Caveat',
  'Cookie',
  'Allura',
  'Amatic SC',
  'Homemade Apple',
  'Marck Script',
  'Tangerine',
  'Yellowtail',
  'Berkshire Swash',
  'Bilbo',
  'Italianno',
  'Parisienne',
];

const GOOGLE_MONO = [
  'Fira Code',
  'JetBrains Mono',
  'Inconsolata',
  'Roboto Mono',
  'Source Code Pro',
  'Space Mono',
  'IBM Plex Mono',
  'Cousine',
  'Geist Mono',
];

/**
 * Curated Fontshare starter set — design-forward options that fill the gaps in
 * Google's library: contrast serifs for upscale dining (Sentient, Boska,
 * Zodiak, Gambetta), crisp grotesques (General Sans, Switzer, Satoshi), and
 * high-impact display faces (Clash Display, Tanker, Melodrama).
 */
const FONTSHARE: Array<{ family: string; slug: string; category: FontCategory }> = [
  { family: 'General Sans', slug: 'general-sans', category: 'sans' },
  { family: 'Switzer', slug: 'switzer', category: 'sans' },
  { family: 'Satoshi', slug: 'satoshi', category: 'sans' },
  { family: 'Clash Display', slug: 'clash-display', category: 'display' },
  { family: 'Tanker', slug: 'tanker', category: 'display' },
  { family: 'Melodrama', slug: 'melodrama', category: 'serif' },
  { family: 'Sentient', slug: 'sentient', category: 'serif' },
  { family: 'Boska', slug: 'boska', category: 'serif' },
  { family: 'Zodiak', slug: 'zodiak', category: 'serif' },
  { family: 'Gambetta', slug: 'gambetta', category: 'serif' },
];

function googleEntries(families: string[], category: FontCategory): FontEntry[] {
  return families.map((family) => ({ family, source: 'google' as const, category }));
}

export const FONT_CATALOG: readonly FontEntry[] = [
  ...googleEntries(GOOGLE_SANS, 'sans'),
  ...googleEntries(GOOGLE_SERIF, 'serif'),
  ...googleEntries(GOOGLE_DISPLAY, 'display'),
  ...googleEntries(GOOGLE_SCRIPT, 'script'),
  ...googleEntries(GOOGLE_MONO, 'mono'),
  ...FONTSHARE.map((f) => ({ family: f.family, source: 'fontshare' as const, category: f.category, slug: f.slug })),
];

/** Lookup by lowercased family name AND by Fontshare slug, so either form resolves. */
const LOOKUP: Map<string, FontEntry> = (() => {
  const m = new Map<string, FontEntry>();
  for (const entry of FONT_CATALOG) {
    m.set(entry.family.toLowerCase(), entry);
    if (entry.slug) m.set(entry.slug.toLowerCase(), entry);
  }
  return m;
})();

/** Strip quotes/whitespace from a stored font name. */
function clean(name: string): string {
  return name
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
}

/**
 * Resolve a stored font name (any casing, quotes, or Fontshare slug) to a
 * catalog entry, or undefined if the platform can't render it.
 */
export function resolveFont(name: string | undefined | null): FontEntry | undefined {
  if (!name) return undefined;
  const c = clean(name);
  if (!c) return undefined;
  return LOOKUP.get(c.toLowerCase());
}

// ── Resolved theme fonts (attached to storefront payloads) ──────────────────

export interface ResolvedFont {
  /** The raw name stored in the theme (e.g. "omnes-pro"). Kept for honesty. */
  requested: string;
  /** Whether the platform can actually render this font. */
  renderable: boolean;
  /** Canonical family if renderable, else null. */
  family: string | null;
  source: FontSource | null;
  /** The `font-family` value to apply, e.g. '"General Sans", sans-serif'. Null if unrenderable. */
  cssFamily: string | null;
}

export interface ResolvedThemeFonts {
  heading: ResolvedFont | null;
  body: ResolvedFont | null;
  /** CDN stylesheet URLs the renderer should inject (one per source in use). */
  stylesheets: string[];
}

const WEIGHTS = [400, 500, 600, 700];

function googleStylesheet(entries: FontEntry[]): string {
  const families = entries.map((e) => `family=${encodeURIComponent(e.family)}:wght@${WEIGHTS.join(';')}`).join('&');
  return `https://fonts.googleapis.com/css2?${families}&display=swap`;
}

function fontshareStylesheet(entries: FontEntry[]): string {
  const families = entries.map((e) => `f[]=${e.slug}@${WEIGHTS.join(',')}`).join('&');
  return `https://api.fontshare.com/v2/css?${families}&display=swap`;
}

function resolveOne(requested: string | undefined): ResolvedFont | null {
  if (!requested || !clean(requested)) return null;
  const entry = resolveFont(requested);
  if (!entry) {
    return { requested: clean(requested), renderable: false, family: null, source: null, cssFamily: null };
  }
  return {
    requested: clean(requested),
    renderable: true,
    family: entry.family,
    source: entry.source,
    cssFamily: `"${entry.family}", ${CATEGORY_FALLBACK[entry.category]}`,
  };
}

/**
 * Resolve a theme's heading + body fonts to renderable info + the CDN
 * stylesheets to load. Pure function — no DB, safe to call at serve time.
 *
 * `headingFont` falls back to the legacy `fontFamily` field for old storefronts.
 */
export function resolveThemeFonts(theme: unknown): ResolvedThemeFonts {
  const t = (theme ?? {}) as { headingFont?: unknown; bodyFont?: unknown; fontFamily?: unknown };
  const headingName =
    typeof t.headingFont === 'string' ? t.headingFont : typeof t.fontFamily === 'string' ? t.fontFamily : undefined;
  const bodyName = typeof t.bodyFont === 'string' ? t.bodyFont : undefined;

  const heading = resolveOne(headingName);
  const body = resolveOne(bodyName);

  const renderable = [heading, body].filter((f): f is ResolvedFont => Boolean(f?.renderable && f.family));
  const entries = renderable.map((f) => resolveFont(f.family)).filter((e): e is FontEntry => Boolean(e));

  // De-dupe (heading + body may be the same family) and group by source.
  const byFamily = new Map(entries.map((e) => [e.family, e]));
  const unique = [...byFamily.values()];
  const google = unique.filter((e) => e.source === 'google');
  const fontshare = unique.filter((e) => e.source === 'fontshare');

  const stylesheets: string[] = [];
  if (google.length) stylesheets.push(googleStylesheet(google));
  if (fontshare.length) stylesheets.push(fontshareStylesheet(fontshare));

  return { heading, body, stylesheets };
}

// ── Catalog listing (for the builder font picker) ───────────────────────────

export interface FontCatalogItem {
  family: string;
  source: FontSource;
  category: FontCategory;
}

/** The public palette the operator builder offers as "available fonts". */
export function listFontCatalog(): FontCatalogItem[] {
  return FONT_CATALOG.map(({ family, source, category }) => ({ family, source, category }));
}
