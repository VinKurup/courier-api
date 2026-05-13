import { MapperService } from './mapper.service';
import type { ExtractedSite, ExtractedSection, ExtractedMedia } from './extractor.service';

function buildExtracted(overrides: Partial<ExtractedSite> = {}): ExtractedSite {
  return {
    brand: { name: 'Saigon Taste' },
    contact: {},
    social: {},
    sections: [],
    media: [],
    theme: {},
    sourceUrls: [],
    ...overrides,
  };
}

function section(partial: Partial<ExtractedSection> & { sourceUrl: string; kind: string }): ExtractedSection {
  return partial as ExtractedSection;
}

function image(partial: Partial<ExtractedMedia> & { url: string; sourceUrl: string }): ExtractedMedia {
  return partial as ExtractedMedia;
}

describe('MapperService.map', () => {
  let mapper: MapperService;
  beforeEach(() => {
    mapper = new MapperService();
  });

  it('produces the plumbing sections (menu, hours, cta, footer) even with empty input', () => {
    const draft = mapper.map(buildExtracted());
    const types = draft.sections.map((s) => s.type);
    expect(types).toContain('menu');
    expect(types).toContain('hours');
    expect(types).toContain('cta');
    expect(types).toContain('footer');
    // First section must be a hero of some kind.
    expect(['hero', 'split_hero']).toContain(types[0]);
  });

  it('keeps story-page image with the about section, food images in the gallery', () => {
    const STORY = 'https://saigon.test/our-story';
    const FOOD = 'https://saigon.test/';
    const draft = mapper.map(
      buildExtracted({
        sections: [
          section({
            sourceUrl: STORY,
            kind: 'story',
            heading: 'Our Story',
            body: 'A'.repeat(200),
          }),
        ],
        media: [
          image({ url: 'cdn://story.jpg', sourceUrl: STORY, contextHint: 'team' }),
          image({ url: 'cdn://pho.jpg', sourceUrl: FOOD, contextHint: 'food' }),
          image({ url: 'cdn://bahn-mi.jpg', sourceUrl: FOOD, contextHint: 'food' }),
          image({ url: 'cdn://noodles.jpg', sourceUrl: FOOD, contextHint: 'food' }),
        ],
      }),
    );

    const about = draft.sections.find((s) => s.type === 'about');
    expect(about).toBeDefined();
    const grid = draft.sections.find((s) => s.type === 'image_grid');
    expect(grid).toBeDefined();

    // The story image (cdn://story.jpg) MUST NOT be in the gallery.
    const galleryUrls = ((grid?.props.images as Array<{ url: string }>) ?? []).map((i) => i.url);
    expect(galleryUrls).not.toContain('cdn://story.jpg');
    // Food images SHOULD be in the gallery.
    expect(galleryUrls).toEqual(expect.arrayContaining(['cdn://pho.jpg', 'cdn://bahn-mi.jpg', 'cdn://noodles.jpg']));
  });

  it('renders unknown section kinds as generic featured sections (no kind is dropped)', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        sections: [
          section({
            sourceUrl: HOME,
            kind: 'awards',
            heading: 'Featured in Eater Edmonton',
            body: 'Best new restaurant 2024 according to multiple local publications.',
          }),
          section({
            sourceUrl: HOME,
            kind: 'catering',
            heading: 'Private Events',
            body: 'We cater weddings, corporate events, and family gatherings of 20-200 guests.',
          }),
        ],
      }),
    );
    const featured = draft.sections.filter((s) => s.type === 'featured');
    expect(featured).toHaveLength(2);
    expect(featured[0].props.heading).toBe('Featured in Eater Edmonton');
    expect(featured[1].props.heading).toBe('Private Events');
  });

  it('uses hero section image when one is present', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        sections: [
          section({ sourceUrl: HOME, kind: 'hero', heading: 'Welcome', body: 'Taste of Vietnam in Edmonton.' }),
        ],
        media: [image({ url: 'cdn://hero.jpg', sourceUrl: HOME, contextHint: 'hero' })],
      }),
    );
    const hero = draft.sections[0];
    expect(hero.type).toBe('split_hero');
    expect(hero.props.image).toBe('cdn://hero.jpg');
  });

  it('falls back to gradient hero when no hero image is available', () => {
    const draft = mapper.map(
      buildExtracted({
        brand: { name: 'Saigon Taste', tagline: 'Authentic Vietnamese' },
      }),
    );
    expect(draft.sections[0].type).toBe('hero');
    expect(draft.sections[0].props.headline).toBe('Saigon Taste');
  });

  it('excludes logos and decorative images from the gallery', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        media: [
          image({ url: 'cdn://logo.svg', sourceUrl: HOME, contextHint: 'logo' }),
          image({ url: 'cdn://pattern.png', sourceUrl: HOME, contextHint: 'decorative' }),
          image({ url: 'cdn://pho.jpg', sourceUrl: HOME, contextHint: 'food' }),
          image({ url: 'cdn://bahn-mi.jpg', sourceUrl: HOME, contextHint: 'food' }),
          image({ url: 'cdn://dining.jpg', sourceUrl: HOME, contextHint: 'interior' }),
        ],
      }),
    );
    const grid = draft.sections.find((s) => s.type === 'image_grid');
    const urls = ((grid?.props.images as Array<{ url: string }>) ?? []).map((i) => i.url);
    expect(urls).not.toContain('cdn://logo.svg');
    expect(urls).not.toContain('cdn://pattern.png');
    expect(urls).toEqual(expect.arrayContaining(['cdn://pho.jpg', 'cdn://bahn-mi.jpg', 'cdn://dining.jpg']));
  });

  it('omits image grid when fewer than 3 gallery-eligible images exist', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        media: [
          image({ url: 'cdn://pho.jpg', sourceUrl: HOME, contextHint: 'food' }),
          image({ url: 'cdn://bahn-mi.jpg', sourceUrl: HOME, contextHint: 'food' }),
        ],
      }),
    );
    expect(draft.sections.find((s) => s.type === 'image_grid')).toBeUndefined();
  });

  it('does not assign the same image to multiple sections', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        sections: [
          section({ sourceUrl: HOME, kind: 'hero', heading: 'H', body: 'B' }),
        ],
        media: [
          image({ url: 'cdn://1.jpg', sourceUrl: HOME, contextHint: 'food' }),
          image({ url: 'cdn://2.jpg', sourceUrl: HOME, contextHint: 'food' }),
          image({ url: 'cdn://3.jpg', sourceUrl: HOME, contextHint: 'food' }),
        ],
      }),
    );
    const hero = draft.sections[0];
    const grid = draft.sections.find((s) => s.type === 'image_grid');
    const heroUrl = hero.props.image as string;
    const gridUrls = ((grid?.props.images as Array<{ url: string }>) ?? []).map((i) => i.url);
    expect(gridUrls).not.toContain(heroUrl);
  });

  it('merges extracted theme over the default theme', () => {
    const draft = mapper.map(
      buildExtracted({
        theme: {
          backgroundColor: '#FBF26A',
          primaryColor: '#E8602E',
          headingFont: 'Bowlby One SC',
        },
      }),
    );
    expect(draft.theme.backgroundColor).toBe('#FBF26A');
    expect(draft.theme.primaryColor).toBe('#E8602E');
    expect(draft.theme.headingFont).toBe('Bowlby One SC');
    // Untouched fields keep their defaults.
    expect(draft.theme.bodyFont).toBe('Inter');
    expect(draft.theme.spacing).toBe('normal');
  });

  it('falls back to defaults when extracted theme is empty', () => {
    const draft = mapper.map(buildExtracted({ theme: {} }));
    expect(draft.theme.backgroundColor).toBe('#FAFAFA');
    expect(draft.theme.primaryColor).toBe('#1A1A1A');
    expect(draft.theme.headingFont).toBe('Playfair Display');
  });

  it('preserves the original font name regardless of whether it can be rendered', () => {
    // The mapper does NOT validate fonts. Whether a font is renderable is the
    // storefront frontend's call (it checks the name against a Google Fonts
    // list at render time and falls back if unknown). The theme record stays
    // truthful so the builder UI can show "your original site used omnes-pro".
    const draft = mapper.map(
      buildExtracted({
        theme: {
          headingFont: 'omnes-pro',
          bodyFont: 'Helvetica Neue',
          backgroundColor: '#FBF26A',
          primaryColor: '#ED7036',
        },
      }),
    );
    expect(draft.theme.headingFont).toBe('omnes-pro');
    expect(draft.theme.bodyFont).toBe('Helvetica Neue');
    expect(draft.theme.backgroundColor).toBe('#FBF26A');
    expect(draft.theme.primaryColor).toBe('#ED7036');
  });

  it('emits a full_bleed_banner when the hero section is image-only (banner kind + no body)', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        sections: [
          section({
            sourceUrl: HOME,
            kind: 'banner',
            // No body — the source's banner has no text overlay.
          }),
        ],
        media: [image({ url: 'cdn://lotus.jpg', sourceUrl: HOME, contextHint: 'banner' })],
      }),
    );
    const banner = draft.sections.find((s) => s.type === 'full_bleed_banner');
    expect(banner).toBeDefined();
    expect(banner?.props.image).toBe('cdn://lotus.jpg');
    // No split_hero should also appear.
    expect(draft.sections.find((s) => s.type === 'split_hero')).toBeUndefined();
  });

  it('keeps split_hero when the hero section has meaningful body copy alongside the image', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        sections: [
          section({
            sourceUrl: HOME,
            kind: 'hero',
            heading: 'Welcome',
            body: 'A real hero with substantive body content alongside its image.',
          }),
        ],
        media: [image({ url: 'cdn://hero.jpg', sourceUrl: HOME, contextHint: 'hero' })],
      }),
    );
    expect(draft.sections.find((s) => s.type === 'split_hero')).toBeDefined();
    expect(draft.sections.find((s) => s.type === 'full_bleed_banner')).toBeUndefined();
  });

  it('emits full_bleed_banner when kind is banner even with a short tagline-style body', () => {
    const HOME = 'https://r.test/';
    const draft = mapper.map(
      buildExtracted({
        sections: [
          section({
            sourceUrl: HOME,
            kind: 'banner',
            body: 'short tag', // under MIN_HERO_BODY_CHARS
          }),
        ],
        media: [image({ url: 'cdn://lotus.jpg', sourceUrl: HOME, contextHint: 'banner' })],
      }),
    );
    expect(draft.sections.find((s) => s.type === 'full_bleed_banner')).toBeDefined();
  });

});
