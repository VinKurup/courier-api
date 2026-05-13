import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type {
  ExtractedMedia,
  ExtractedSection,
  ExtractedSite,
  ExtractedTheme,
} from './extractor.service';

interface StorefrontSection {
  id: string;
  type: string;
  props: Record<string, unknown>;
}

interface StorefrontTheme {
  primaryColor?: string;
  backgroundColor?: string;
  textColor?: string;
  accentColor?: string;
  headingFont?: string;
  bodyFont?: string;
  borderRadius?: 'none' | 'sm' | 'md' | 'lg' | 'full';
  spacing?: 'compact' | 'normal' | 'spacious';
}

export interface MappedDraft {
  sections: StorefrontSection[];
  theme: StorefrontTheme;
  /**
   * Always empty — menu extraction is owned by the menu agent pipeline.
   * Retained for backwards compatibility with the IngestionJob.proposedMenuItems
   * column; can be dropped from the prisma schema in a follow-up.
   */
  menuItemProposals: never[];
}

// Kinds the mapper renders with a dedicated section type. Any other kind
// returned by the LLM is rendered as a generic `featured` section so nothing
// is dropped just because we don't recognize it.
const HERO_KINDS = new Set(['hero']);
// Banner kinds represent image-led blocks where the picture is the message
// and any text lives in a separate section below — distinct from a hero
// where image + headline + body sit together.
const BANNER_KINDS = new Set(['banner', 'landing', 'welcome', 'cover', 'illustration']);
const ABOUT_KINDS = new Set(['about', 'story', 'our story', 'our_story', 'our-story', 'about us', 'about_us', 'about-us']);
// Image hints we never want in the gallery.
const GALLERY_BLOCKED_HINTS = new Set(['logo', 'logos', 'icon', 'icons', 'decorative', 'background', 'pattern', 'texture', 'favicon']);

const MAX_FEATURED_SECTIONS = 4; // cap to keep the draft scannable
const MAX_GALLERY_IMAGES = 12; // generous default; user trims in the builder
const MIN_GALLERY_IMAGES = 3;
const MIN_ABOUT_BODY_CHARS = 60;
// Below this body length, a hero/banner section is treated as image-only
// and rendered as `full_bleed_banner` instead of `split_hero`.
const MIN_HERO_BODY_CHARS = 30;

@Injectable()
export class MapperService {
  /**
   * Pure function: extracted site → ordered storefront sections + theme.
   *
   * Smart-schema consumer: walks `extracted.sections` (open-ended kinds) and
   * `extracted.media` (with sourceUrl provenance) to assemble a draft where
   * images stay close to the content they were found alongside. Theme tokens
   * come from `extracted.theme` (the LLM's inference from the homepage head);
   * missing fields fall back to the platform default.
   */
  map(extracted: ExtractedSite): MappedDraft {
    const sections: StorefrontSection[] = [];
    const usedImages = new Set<string>();
    const media = extracted.media ?? [];
    const extractedSections = extracted.sections ?? [];

    const brandName = extracted.brand.name?.trim() || undefined;
    const brandTagline = extracted.brand.tagline?.trim() || undefined;

    // 1. Hero. Prefer an explicit hero section; fall back to the first
    // banner-shaped one; finally synthesize one from brand info.
    const heroSection =
      pickSection(extractedSections, HERO_KINDS) ??
      pickSection(extractedSections, BANNER_KINDS);
    const heroImage = pickImage(media, {
      sourceUrl: heroSection?.sourceUrl,
      preferHints: ['hero', 'banner'],
      avoidHints: GALLERY_BLOCKED_HINTS,
      used: usedImages,
    });
    const heroHeadline = heroSection?.heading ?? brandName ?? 'Welcome';
    const heroSubhead = trimSubhead(heroSection?.body) ?? brandTagline;

    if (heroImage) {
      usedImages.add(heroImage.url);
      // Decide between full_bleed_banner (image-only, like an illustration leading
      // the page) vs split_hero (image + meaningful copy side-by-side). The signal
      // is whether the source actually has hero-level copy alongside the image:
      // a kind of "banner" plus no body OR a short body where the LLM's whole
      // text contribution is just the brand name = banner-shaped.
      const isBannerKind = heroSection && BANNER_KINDS.has(heroSection.kind.toLowerCase());
      const hasMeaningfulBody = Boolean(
        heroSection?.body && heroSection.body.trim().length >= MIN_HERO_BODY_CHARS,
      );
      if (isBannerKind && !hasMeaningfulBody) {
        sections.push({
          id: id('banner'),
          type: 'full_bleed_banner',
          props: {
            image: heroImage.url,
            alt: heroHeadline,
          },
        });
      } else {
        sections.push({
          id: id('hero'),
          type: 'split_hero',
          props: {
            headline: heroHeadline,
            subtitle: heroSubhead ?? '',
            image: heroImage.url,
            imageSide: 'right',
          },
        });
      }
    } else {
      sections.push({
        id: id('hero'),
        type: 'hero',
        props: {
          headline: heroHeadline,
          subtitle: heroSubhead ?? '',
          layout: 'centered',
        },
      });
    }

    // 2. About — first qualifying about/story section. Image preference: same
    // source page as the about copy. Marking the image as used here keeps the
    // story-page photo from leaking into the food gallery later.
    const aboutSection = pickSection(extractedSections, ABOUT_KINDS, (s) =>
      Boolean(s.body && s.body.length >= MIN_ABOUT_BODY_CHARS),
    );
    if (aboutSection) {
      const aboutImage = pickImage(media, {
        sourceUrl: aboutSection.sourceUrl,
        avoidHints: GALLERY_BLOCKED_HINTS,
        used: usedImages,
      });
      const aboutProps: Record<string, unknown> = {
        heading: aboutSection.heading ?? 'About us',
        text: aboutSection.body!,
        layout: 'centered',
      };
      if (aboutImage) {
        aboutProps.image = aboutImage.url;
        usedImages.add(aboutImage.url);
      }
      sections.push({ id: id('about'), type: 'about', props: aboutProps });
    }

    // 3. Featured sections — every other kind with renderable content. Each
    // becomes a `featured` storefront section. Images preferred from the same
    // source page; logo/decorative hints excluded.
    const usedSectionIds = new Set<ExtractedSection>();
    if (heroSection) usedSectionIds.add(heroSection);
    if (aboutSection) usedSectionIds.add(aboutSection);

    const featuredCandidates = extractedSections.filter(
      (s) => !usedSectionIds.has(s) && hasRenderableContent(s),
    );
    for (const s of featuredCandidates.slice(0, MAX_FEATURED_SECTIONS)) {
      const img = pickImage(media, {
        sourceUrl: s.sourceUrl,
        avoidHints: GALLERY_BLOCKED_HINTS,
        used: usedImages,
      });
      const props: Record<string, unknown> = {
        heading: s.heading ?? humanizeKind(s.kind),
        text: s.body ?? '',
      };
      if (img) {
        props.image = img.url;
        usedImages.add(img.url);
      }
      if (s.cta?.text) {
        props.cta = { text: s.cta.text, href: s.cta.href };
      }
      sections.push({ id: id('featured'), type: 'featured', props });
    }

    // 4. Gallery — leftover non-logo, non-decorative images.
    const galleryImages = media.filter(
      (m) => !usedImages.has(m.url) && !isGalleryBlocked(m),
    );
    if (galleryImages.length >= MIN_GALLERY_IMAGES) {
      sections.push({
        id: id('image-grid'),
        type: 'image_grid',
        props: {
          heading: 'From the kitchen',
          columns: 3,
          featureFirst: true,
          images: galleryImages.slice(0, MAX_GALLERY_IMAGES).map((m) => ({ url: m.url })),
        },
      });
    }

    // 5-8. Plumbing sections (always present).
    sections.push({
      id: id('menu'),
      type: 'menu',
      props: { layout: 'list', showImages: true },
    });
    sections.push({
      id: id('hours'),
      type: 'hours',
      props: { heading: 'Hours & Location' },
    });
    sections.push({
      id: id('cta'),
      type: 'cta',
      props: {
        heading: 'Hungry?',
        text: 'Order online for delivery or pickup.',
        buttonText: 'Order Now',
      },
    });
    sections.push({
      id: id('footer'),
      type: 'footer',
      props: {
        text: brandName
          ? `© ${new Date().getFullYear()} ${brandName}. All rights reserved.`
          : undefined,
        showPoweredBy: true,
      },
    });

    return {
      sections,
      theme: this.mergeTheme(extracted.theme),
      menuItemProposals: [],
    };
  }

  /**
   * Merge the LLM-extracted theme into platform defaults. Any defined field
   * from the LLM wins; undefined fields fall back to the default.
   *
   * Font names pass through unmodified — we deliberately preserve the
   * original name (e.g. "omnes-pro") so the storefront UI can show what the
   * source site actually used. Whether a given font is *renderable* is the
   * storefront frontend's call (it knows which font sources it loads from);
   * we don't strip values here based on rendering assumptions.
   */
  private mergeTheme(extractedTheme?: ExtractedTheme): StorefrontTheme {
    const base = this.defaultTheme();
    if (!extractedTheme) return base;
    return {
      ...base,
      ...(extractedTheme.primaryColor ? { primaryColor: extractedTheme.primaryColor } : {}),
      ...(extractedTheme.backgroundColor ? { backgroundColor: extractedTheme.backgroundColor } : {}),
      ...(extractedTheme.accentColor ? { accentColor: extractedTheme.accentColor } : {}),
      ...(extractedTheme.textColor ? { textColor: extractedTheme.textColor } : {}),
      ...(extractedTheme.headingFont ? { headingFont: extractedTheme.headingFont } : {}),
      ...(extractedTheme.bodyFont ? { bodyFont: extractedTheme.bodyFont } : {}),
    };
  }

  /**
   * Platform default theme used when the LLM omits a field.
   */
  private defaultTheme(): StorefrontTheme {
    return {
      primaryColor: '#1A1A1A',
      backgroundColor: '#FAFAFA',
      textColor: '#1A1A1A',
      accentColor: '#C5A059',
      headingFont: 'Playfair Display',
      bodyFont: 'Inter',
      borderRadius: 'md',
      spacing: 'normal',
    };
  }
}

// ============ Helpers ============

function id(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

/**
 * Find the first section whose kind matches one of the allowed values
 * (case-insensitive, whitespace-tolerant). Optional predicate filters further.
 */
function pickSection(
  sections: ExtractedSection[],
  allowedKinds: Set<string>,
  predicate?: (s: ExtractedSection) => boolean,
): ExtractedSection | undefined {
  for (const s of sections) {
    const k = s.kind.toLowerCase().trim();
    if (!allowedKinds.has(k)) continue;
    if (predicate && !predicate(s)) continue;
    return s;
  }
  return undefined;
}

interface PickImageOpts {
  /** Prefer images from this page if available. */
  sourceUrl?: string;
  /** Prefer images whose contextHint matches one of these. */
  preferHints?: string[];
  /** Exclude images whose contextHint matches one of these. */
  avoidHints?: Set<string>;
  /** URLs already used elsewhere; skip them. */
  used: Set<string>;
}

/**
 * Score-based image picker. Higher score wins. Returns undefined when NO
 * candidate scores positively — i.e. when neither proximity (sourceUrl) nor a
 * preferred hint matched. This is deliberate: a random food image is worse
 * than no image, so we'd rather fall back to a text-only section than
 * misplace a photo (which is exactly the bug the smart schema exists to fix).
 */
function pickImage(media: ExtractedMedia[], opts: PickImageOpts): ExtractedMedia | undefined {
  const candidates = media.filter((m) => !opts.used.has(m.url));
  if (candidates.length === 0) return undefined;

  const preferHints = new Set((opts.preferHints ?? []).map((h) => h.toLowerCase()));
  let best: { item: ExtractedMedia; score: number } | undefined;

  for (const m of candidates) {
    const hint = m.contextHint?.toLowerCase();
    if (opts.avoidHints && hint && opts.avoidHints.has(hint)) continue;
    let score = 0;
    if (opts.sourceUrl && m.sourceUrl === opts.sourceUrl) score += 10;
    if (hint && preferHints.has(hint)) score += 5;
    if (!best || score > best.score) best = { item: m, score };
  }
  if (!best || best.score === 0) return undefined;
  return best.item;
}

function isGalleryBlocked(m: ExtractedMedia): boolean {
  const hint = m.contextHint?.toLowerCase();
  return Boolean(hint && GALLERY_BLOCKED_HINTS.has(hint));
}

function hasRenderableContent(s: ExtractedSection): boolean {
  if (s.body && s.body.trim().length > 20) return true;
  if (s.heading && s.heading.trim().length > 0 && s.cta) return true;
  return false;
}

function trimSubhead(body?: string): string | undefined {
  if (!body) return undefined;
  const oneLine = body.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= 180) return oneLine;
  return oneLine.slice(0, 177).replace(/\s+\S*$/, '') + '...';
}

function humanizeKind(kind: string): string {
  return kind
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}
