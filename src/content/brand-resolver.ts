const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;

export interface BrandColor {
  name: string;
  hex: string;
}

export interface OrgAssets {
  logos?: Record<string, string>;
  logoUrl?: string;
  [key: string]: unknown;
}

export interface ResolvedBrand {
  primaryColor: string;
  logoUrl: string | null;
}

const DEFAULT_PRIMARY = '#1A1A1A';

/**
 * Resolve a `primaryColor` and `logoUrl` from the real Organization shapes:
 *   - `brandProfile.colors` is `Array<{ name: string; hex: string }>`
 *   - `assets.logos` is `Record<variantKey, url>` (shape-mode, e.g. "square-dark")
 *   - legacy fallback: `assets.logoUrl`
 *
 * Color precedence:
 *   1. First entry whose name (case-insensitive) contains 'primary'.
 *   2. First entry whose name (case-insensitive) contains 'brand'.
 *   3. First entry in the array.
 *   4. Default '#1A1A1A' (also used when resolved hex fails hex validation).
 *
 * Logo variant precedence (mirrors the default upload variant in brand.controller.ts):
 *   1. logos['default']
 *   2. logos['default-dark']
 *   3. logos['default-light']
 *   4. First value in logos map.
 *   5. Legacy assets.logoUrl.
 *   6. null.
 */
export function resolveBrandForRender(
  colors: BrandColor[] | null | undefined,
  assets: OrgAssets | null | undefined,
): ResolvedBrand {
  // --- primary color ---
  let primaryColor = DEFAULT_PRIMARY;
  if (Array.isArray(colors) && colors.length > 0) {
    const byName = (sub: string) =>
      colors.find((c) => c.name.toLowerCase().includes(sub));
    const candidate = byName('primary') ?? byName('brand') ?? colors[0];
    if (candidate && HEX_RE.test(candidate.hex)) {
      primaryColor = candidate.hex;
    }
  }

  // --- logo url ---
  let logoUrl: string | null = null;
  const logos = assets?.logos;
  if (logos && typeof logos === 'object') {
    const PREFERRED = ['default', 'default-dark', 'default-light'];
    for (const key of PREFERRED) {
      if (logos[key]) {
        logoUrl = logos[key];
        break;
      }
    }
    if (!logoUrl) {
      const first = Object.values(logos).find((v) => typeof v === 'string' && v);
      if (first) logoUrl = first as string;
    }
  }
  if (!logoUrl && assets?.logoUrl) {
    logoUrl = assets.logoUrl;
  }

  return { primaryColor, logoUrl };
}
