import {
  heroImageFromSections,
  injectSeoHead,
  renderRobotsTxt,
  renderSeoHead,
  renderSitemapIndex,
  renderSitemapXml,
  SEO_HEAD_MARKER,
  type SeoPayload,
} from './seo.renderer';

const samplePayload = (): SeoPayload => ({
  storefront: {
    seoTitle: "Joe's Burgers",
    seoDescription: 'Hand-pressed burgers in Edmonton.',
    faviconUrl: 'https://cdn.example.com/favicon.png',
    theme: { heroImageUrl: 'https://cdn.example.com/hero.jpg' },
  },
  restaurant: {
    name: "Joe's Burgers",
    address: '123 Main St',
    address2: null,
    city: 'Edmonton',
    province: 'AB',
    postalCode: 'T5J 0K1',
    country: 'CA',
    lat: 53.5461,
    lng: -113.4938,
    phone: '+17801234567',
    email: 'hi@joes.example',
    acceptsReservations: true,
  },
  menu: [
    {
      name: 'Burgers',
      description: 'Made fresh',
      items: [
        {
          item: {
            name: 'Classic',
            description: '6oz beef patty',
            priceInCents: 1299,
            imageUrl: 'https://cdn.example.com/classic.jpg',
          },
        },
      ],
    },
  ],
  operatingHours: [
    { dayOfWeek: 'MONDAY', openTime: '11:00', closeTime: '22:00' },
    { dayOfWeek: 'TUESDAY', openTime: '11:00', closeTime: '22:00' },
    { dayOfWeek: 'SATURDAY', openTime: '10:00', closeTime: '23:00' },
  ],
});

describe('renderSeoHead', () => {
  it('emits title, description, canonical, og, twitter, and JSON-LD', () => {
    const html = renderSeoHead({
      payload: samplePayload(),
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    expect(html).toContain('<title>Joe&#39;s Burgers</title>');
    expect(html).toContain('<meta name="description" content="Hand-pressed burgers in Edmonton."');
    expect(html).toContain('<link rel="canonical" href="https://joes.runyourtable.com/"');
    expect(html).toContain('<meta property="og:image" content="https://cdn.example.com/hero.jpg"');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image"');
    expect(html).toContain('"@type":"Restaurant"');
    expect(html).toContain('"@type":"BreadcrumbList"');
  });

  it('prefixes the title for the menu route and includes Menu JSON-LD', () => {
    const html = renderSeoHead({
      payload: samplePayload(),
      route: 'menu',
      canonicalUrl: 'https://joes.runyourtable.com/menu',
    });
    expect(html).toContain('<title>Order Online — Joe&#39;s Burgers</title>');
    expect(html).toContain('"@type":"Menu"');
    expect(html).toContain('"price":"12.99"');
    expect(html).toContain('"priceCurrency":"CAD"');
  });

  it('falls back to restaurant name + city/province when SEO fields are null', () => {
    const payload = samplePayload();
    payload.storefront.seoTitle = null;
    payload.storefront.seoDescription = null;
    const html = renderSeoHead({
      payload,
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    expect(html).toContain('<title>Joe&#39;s Burgers</title>');
    expect(html).toContain('content="Order from Joe&#39;s Burgers in Edmonton, AB."');
  });

  it('collapses identical-window operating days into one OpeningHoursSpecification entry', () => {
    const html = renderSeoHead({
      payload: samplePayload(),
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    // Mon+Tue share 11-22; Sat has its own 10-23 — expect exactly two entries
    const matches = html.match(/"OpeningHoursSpecification"/g);
    expect(matches?.length).toBe(2);
  });

  it('uses summary twitter card and omits og:image when no hero image is set', () => {
    const payload = samplePayload();
    payload.storefront.theme = {};
    const html = renderSeoHead({
      payload,
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    expect(html).not.toContain('og:image');
    expect(html).toContain('<meta name="twitter:card" content="summary"');
  });

  it('preloads the hero image on the home route', () => {
    const html = renderSeoHead({
      payload: samplePayload(),
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    expect(html).toContain(
      '<link rel="preload" as="image" href="https://cdn.example.com/hero.jpg" fetchpriority="high" />',
    );
  });

  it('does not emit a hero preload on non-home routes', () => {
    const html = renderSeoHead({
      payload: samplePayload(),
      route: 'menu',
      canonicalUrl: 'https://joes.runyourtable.com/menu',
    });
    expect(html).not.toContain('rel="preload" as="image"');
  });

  it('omits the hero preload when there is no hero image', () => {
    const payload = samplePayload();
    payload.storefront.theme = {};
    const html = renderSeoHead({
      payload,
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    expect(html).not.toContain('rel="preload" as="image"');
  });

  it('prefers a section-sourced hero over theme.heroImageUrl for preload + og:image', () => {
    const payload = samplePayload();
    payload.storefront.heroImageUrl = 'https://cdn.example.com/section-hero.webp';
    const html = renderSeoHead({
      payload,
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    expect(html).toContain(
      '<link rel="preload" as="image" href="https://cdn.example.com/section-hero.webp" fetchpriority="high" />',
    );
    expect(html).toContain('<meta property="og:image" content="https://cdn.example.com/section-hero.webp"');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image"');
  });

  it('escapes </script> sequences inside JSON-LD to prevent breakout', () => {
    const payload = samplePayload();
    payload.restaurant.name = 'Bad </script><script>alert(1)</script>';
    const html = renderSeoHead({
      payload,
      route: 'home',
      canonicalUrl: 'https://joes.runyourtable.com/',
    });
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('\\u003c/script\\u003e');
  });
});

describe('heroImageFromSections', () => {
  it('returns the backgroundImage of the first hero section', () => {
    const sections = [
      { type: 'hero', props: { backgroundImage: 'https://cdn.example.com/a.webp' } },
      { type: 'about', props: { image: 'https://cdn.example.com/b.webp' } },
    ];
    expect(heroImageFromSections(sections)).toBe('https://cdn.example.com/a.webp');
  });

  it('reads the image prop for split_hero and full_bleed_banner', () => {
    expect(
      heroImageFromSections([{ type: 'split_hero', props: { image: 'https://cdn.example.com/s.webp' } }]),
    ).toBe('https://cdn.example.com/s.webp');
    expect(
      heroImageFromSections([{ type: 'full_bleed_banner', props: { image: 'https://cdn.example.com/f.webp' } }]),
    ).toBe('https://cdn.example.com/f.webp');
  });

  it('skips hero-type sections without an image and falls through to the next', () => {
    const sections = [
      { type: 'hero', props: {} },
      { type: 'full_bleed_banner', props: { image: 'https://cdn.example.com/banner.webp' } },
    ];
    expect(heroImageFromSections(sections)).toBe('https://cdn.example.com/banner.webp');
  });

  it('ignores non-hero section types', () => {
    const sections = [
      { type: 'about', props: { image: 'https://cdn.example.com/about.webp' } },
      { type: 'menu', props: {} },
    ];
    expect(heroImageFromSections(sections)).toBeNull();
  });

  it('returns null for missing, non-array, or malformed input', () => {
    expect(heroImageFromSections(null)).toBeNull();
    expect(heroImageFromSections(undefined)).toBeNull();
    expect(heroImageFromSections('nope')).toBeNull();
    expect(heroImageFromSections([null, 42, { type: 'hero' }])).toBeNull();
  });
});

describe('renderRobotsTxt', () => {
  it('allows crawling and points to sitemap for tenant hosts', () => {
    const txt = renderRobotsTxt({ baseUrl: 'https://joes.runyourtable.com', isTenantHost: true });
    expect(txt).toContain('Allow: /');
    expect(txt).toContain('Disallow: /sign-in');
    expect(txt).toContain('Sitemap: https://joes.runyourtable.com/sitemap.xml');
  });

  it('disallows everything for non-tenant API hosts', () => {
    const txt = renderRobotsTxt({ baseUrl: 'https://api.runyourtable.com', isTenantHost: false });
    expect(txt).toBe('User-agent: *\nDisallow: /\n');
  });
});

describe('renderSitemapXml', () => {
  it('includes home + menu for every storefront', () => {
    const xml = renderSitemapXml({
      baseUrl: 'https://joes.runyourtable.com',
      acceptsReservations: false,
      lastmod: new Date('2026-05-19T00:00:00Z'),
    });
    expect(xml).toContain('<loc>https://joes.runyourtable.com/</loc>');
    expect(xml).toContain('<loc>https://joes.runyourtable.com/menu</loc>');
    expect(xml).not.toContain('/book');
    expect(xml).toContain('<lastmod>2026-05-19</lastmod>');
  });

  it('adds /book when reservations are enabled', () => {
    const xml = renderSitemapXml({
      baseUrl: 'https://joes.runyourtable.com',
      acceptsReservations: true,
      lastmod: null,
    });
    expect(xml).toContain('<loc>https://joes.runyourtable.com/book</loc>');
  });
});

describe('renderSitemapIndex', () => {
  it('emits a sitemap entry per live tenant', () => {
    const xml = renderSitemapIndex([
      { loc: 'https://joes.runyourtable.com/sitemap.xml', lastmod: new Date('2026-05-19') },
      { loc: 'https://janes.runyourtable.com/sitemap.xml', lastmod: null },
    ]);
    expect(xml).toContain('<loc>https://joes.runyourtable.com/sitemap.xml</loc>');
    expect(xml).toContain('<loc>https://janes.runyourtable.com/sitemap.xml</loc>');
    expect(xml.match(/<sitemap>/g)?.length).toBe(2);
  });
});

describe('injectSeoHead', () => {
  it('replaces the SEO_HEAD_MARKER token', () => {
    const shell = `<head>\n    ${SEO_HEAD_MARKER}\n  </head>`;
    const out = injectSeoHead(shell, '<title>X</title>');
    expect(out).toContain('<title>X</title>');
    expect(out).not.toContain(SEO_HEAD_MARKER);
  });

  it('falls back to inserting before </head> if the marker is missing', () => {
    const shell = `<head><meta charset="utf-8" /></head>`;
    const out = injectSeoHead(shell, '<title>X</title>');
    expect(out).toContain('<title>X</title>');
    expect(out).toMatch(/<title>X<\/title>\s*<\/head>/);
  });
});
