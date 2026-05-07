import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { ExtractedSite } from './extractor.service';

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
  /** Suggested menu items, surfaced for human review — NOT auto-applied. */
  menuItemProposals: NonNullable<ExtractedSite['menuItems']>;
}

@Injectable()
export class MapperService {
  /**
   * Pure function: extracted site → ordered storefront sections + sensible
   * theme defaults. The agent + user should treat this as a starting draft.
   */
  map(extracted: ExtractedSite): MappedDraft {
    const sections: StorefrontSection[] = [];

    // 1. Hero — required as the first section. Use split_hero when we have an
    // image (it shows the photo clearly); fall back to the gradient hero when
    // we don't.
    const heroImage = extracted.hero?.imageUrl;
    const heroHeadline = extracted.hero?.headline ?? extracted.brand.name ?? 'Welcome';
    const heroSubhead =
      extracted.hero?.subhead ?? extracted.brand.tagline ?? extracted.about?.headline;

    if (heroImage) {
      sections.push({
        id: id('hero'),
        type: 'split_hero',
        props: {
          headline: heroHeadline,
          subtitle: heroSubhead ?? '',
          image: heroImage,
          imageSide: 'right',
        },
      });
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

    // 2. About — only if we got real body copy.
    if (extracted.about?.body && extracted.about.body.length > 60) {
      sections.push({
        id: id('about'),
        type: 'about',
        props: {
          heading: extracted.about.headline ?? 'About us',
          text: extracted.about.body,
          layout: 'centered',
        },
      });
    }

    // 3. Image grid — only when we have ≥3 images beyond the hero.
    const galleryImages = (extracted.gallery?.imageUrls ?? []).filter(
      (u) => u !== heroImage,
    );
    if (galleryImages.length >= 3) {
      sections.push({
        id: id('image-grid'),
        type: 'image_grid',
        props: {
          heading: 'From the kitchen',
          columns: 3,
          featureFirst: true,
          images: galleryImages.slice(0, 7).map((url) => ({ url })),
        },
      });
    }

    // 4. Menu — every storefront needs exactly one menu section.
    sections.push({
      id: id('menu'),
      type: 'menu',
      props: { layout: 'list', showImages: true },
    });

    // 5. Hours — auto-populated from restaurant data, the prop is mostly the heading.
    sections.push({
      id: id('hours'),
      type: 'hours',
      props: { heading: 'Hours & Location' },
    });

    // 6. CTA — drives users back to ordering after they scroll past hours.
    sections.push({
      id: id('cta'),
      type: 'cta',
      props: {
        heading: 'Hungry?',
        text: 'Order online for delivery or pickup.',
        buttonText: 'Order Now',
      },
    });

    // 7. Footer — last.
    sections.push({
      id: id('footer'),
      type: 'footer',
      props: {
        text: extracted.brand.name
          ? `© ${new Date().getFullYear()} ${extracted.brand.name}. All rights reserved.`
          : undefined,
        showPoweredBy: true,
      },
    });

    return {
      sections,
      theme: this.defaultTheme(),
      menuItemProposals: extracted.menuItems ?? [],
    };
  }

  /**
   * Conservative default theme. We don't sample colors from the source image
   * yet — that's a follow-up. These defaults match a clean modern restaurant
   * aesthetic and read well across cuisine styles.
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

function id(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
