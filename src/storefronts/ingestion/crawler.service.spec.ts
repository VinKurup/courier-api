import { CrawlerService } from './crawler.service';

// Vitest globals are enabled via vitest.config.ts.

interface MockResponseInit {
  status?: number;
  contentType?: string;
  body?: string;
}

function mockResponse({ status = 200, contentType = 'text/html', body = '' }: MockResponseInit): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType },
  }) as unknown as Response;
}

/**
 * Build a router-style fetch mock keyed on URL. Unmatched URLs return 404.
 * Each handler can return a Response or null (null → 404).
 */
function buildFetchMock(routes: Record<string, () => Response | null>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const handler = routes[url];
    if (!handler) return mockResponse({ status: 404 });
    const res = handler();
    return res ?? mockResponse({ status: 404 });
  });
}

const HOME_HTML = `
  <html>
    <head><title>Volcano</title><meta property="og:image" content="/img/hero.jpg"></head>
    <body>
      <h1>Volcano</h1>
      <a href="/menu">Menu</a>
      <a href="/about">About</a>
      <a href="/contact">Contact</a>
      <a href="/blog/2024-01">Blog post</a>
      <a href="https://other.example.com/menu">External</a>
      <p>Welcome to Volcano, the best pizza in town.</p>
    </body>
  </html>
`;

const MENU_HTML = `<html><body><h1>Menu</h1><p>Pizza $12, Salad $8</p></body></html>`;
const ABOUT_HTML = `<html><body><h1>About</h1><p>Family-run since 1999.</p></body></html>`;
const CONTACT_HTML = `<html><body><h1>Contact</h1><p>123 Main St</p></body></html>`;

describe('CrawlerService', () => {
  let service: CrawlerService;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    service = new CrawlerService();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('discovers pages via sitemap.xml when present', async () => {
    const sitemap = `<?xml version="1.0"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://volcano.test/menu</loc></url>
        <url><loc>https://volcano.test/about</loc></url>
        <url><loc>https://volcano.test/contact</loc></url>
        <url><loc>https://other.test/menu</loc></url>
      </urlset>`;

    globalThis.fetch = buildFetchMock({
      'https://volcano.test/': () => mockResponse({ body: HOME_HTML }),
      'https://volcano.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap.xml': () =>
        mockResponse({ contentType: 'application/xml', body: sitemap }),
      'https://volcano.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
      'https://volcano.test/menu': () => mockResponse({ body: MENU_HTML }),
      'https://volcano.test/about': () => mockResponse({ body: ABOUT_HTML }),
      'https://volcano.test/contact': () => mockResponse({ body: CONTACT_HTML }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://volcano.test/');

    const urls = pages.map((p) => p.url);
    expect(urls).toContain('https://volcano.test/');
    expect(urls).toContain('https://volcano.test/menu');
    expect(urls).toContain('https://volcano.test/about');
    expect(urls).toContain('https://volcano.test/contact');
    // Cross-host URL must be excluded.
    expect(urls.some((u) => u.startsWith('https://other.test'))).toBe(false);
  });

  it('follows Sitemap: directive in robots.txt', async () => {
    const robots = `User-agent: *\nSitemap: https://volcano.test/custom/sitemap.xml\n`;
    const sitemap = `<?xml version="1.0"?>
      <urlset><url><loc>https://volcano.test/menu</loc></url></urlset>`;

    globalThis.fetch = buildFetchMock({
      'https://volcano.test/': () => mockResponse({ body: HOME_HTML }),
      'https://volcano.test/robots.txt': () =>
        mockResponse({ contentType: 'text/plain', body: robots }),
      'https://volcano.test/custom/sitemap.xml': () =>
        mockResponse({ contentType: 'application/xml', body: sitemap }),
      'https://volcano.test/menu': () => mockResponse({ body: MENU_HTML }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://volcano.test/');
    expect(pages.map((p) => p.url)).toEqual(
      expect.arrayContaining(['https://volcano.test/', 'https://volcano.test/menu']),
    );
  });

  it('recurses one level of sitemap-index', async () => {
    const index = `<?xml version="1.0"?>
      <sitemapindex>
        <sitemap><loc>https://volcano.test/sitemaps/pages.xml</loc></sitemap>
      </sitemapindex>`;
    const inner = `<?xml version="1.0"?>
      <urlset><url><loc>https://volcano.test/menu</loc></url></urlset>`;

    globalThis.fetch = buildFetchMock({
      'https://volcano.test/': () => mockResponse({ body: HOME_HTML }),
      'https://volcano.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap.xml': () =>
        mockResponse({ contentType: 'application/xml', body: index }),
      'https://volcano.test/sitemaps/pages.xml': () =>
        mockResponse({ contentType: 'application/xml', body: inner }),
      'https://volcano.test/menu': () => mockResponse({ body: MENU_HTML }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://volcano.test/');
    expect(pages.map((p) => p.url)).toContain('https://volcano.test/menu');
  });

  it('falls back to homepage links when no sitemap exists', async () => {
    globalThis.fetch = buildFetchMock({
      'https://volcano.test/': () => mockResponse({ body: HOME_HTML }),
      'https://volcano.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
      'https://volcano.test/menu': () => mockResponse({ body: MENU_HTML }),
      'https://volcano.test/about': () => mockResponse({ body: ABOUT_HTML }),
      'https://volcano.test/contact': () => mockResponse({ body: CONTACT_HTML }),
      'https://volcano.test/blog/2024-01': () =>
        mockResponse({ body: '<html><body>Old post</body></html>' }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://volcano.test/');
    const urls = pages.map((p) => p.url);
    expect(urls).toContain('https://volcano.test/menu');
    expect(urls).toContain('https://volcano.test/about');
    expect(urls).toContain('https://volcano.test/contact');
  });

  it('returns only the homepage when no links or sitemap are found', async () => {
    const lonely = `<html><head><title>Lonely</title></head><body><p>Just us.</p></body></html>`;
    globalThis.fetch = buildFetchMock({
      'https://lonely.test/': () => mockResponse({ body: lonely }),
      'https://lonely.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://lonely.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://lonely.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://lonely.test/');
    expect(pages).toHaveLength(1);
    expect(pages[0].url).toBe('https://lonely.test/');
  });

  it('caps total pages at MAX_PAGES (12) even with a huge sitemap', async () => {
    const locs = Array.from({ length: 50 }, (_, i) => `<url><loc>https://big.test/page-${i}</loc></url>`).join('');
    const sitemap = `<?xml version="1.0"?><urlset>${locs}</urlset>`;

    // Single page handler that matches every page-N URL.
    const home = `<html><body>${Array.from({ length: 50 }, (_, i) => `<a href="/page-${i}">${i}</a>`).join('')}</body></html>`;
    const routes: Record<string, () => Response | null> = {
      'https://big.test/': () => mockResponse({ body: home }),
      'https://big.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://big.test/sitemap.xml': () =>
        mockResponse({ contentType: 'application/xml', body: sitemap }),
    };
    for (let i = 0; i < 50; i++) {
      routes[`https://big.test/page-${i}`] = () => mockResponse({ body: '<html><body>x</body></html>' });
    }
    globalThis.fetch = buildFetchMock(routes) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://big.test/');
    expect(pages.length).toBeLessThanOrEqual(12);
    expect(pages.length).toBeGreaterThan(1);
  });

  it('throws when the homepage cannot be fetched', async () => {
    globalThis.fetch = buildFetchMock({}) as unknown as typeof globalThis.fetch;
    await expect(service.crawl('https://nothing.test/')).rejects.toThrow();
  });

  it('parses page text and image URLs', async () => {
    globalThis.fetch = buildFetchMock({
      'https://volcano.test/': () => mockResponse({ body: HOME_HTML }),
      'https://volcano.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
      'https://volcano.test/menu': () =>
        mockResponse({
          body: `<html><body><img src="/img/pizza.jpg"><p>Pizza $12</p></body></html>`,
        }),
      'https://volcano.test/about': () => mockResponse({ body: ABOUT_HTML }),
      'https://volcano.test/contact': () => mockResponse({ body: CONTACT_HTML }),
      'https://volcano.test/blog/2024-01': () => mockResponse({ status: 404 }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://volcano.test/');
    const home = pages.find((p) => p.url === 'https://volcano.test/');
    expect(home?.text).toContain('Welcome to Volcano');
    expect(home?.imageUrls).toContain('https://volcano.test/img/hero.jpg');

    const menu = pages.find((p) => p.url === 'https://volcano.test/menu');
    expect(menu?.imageUrls).toContain('https://volcano.test/img/pizza.jpg');
  });

  it('extracts images from lazy-load attributes (data-src, data-image, data-original)', async () => {
    const lazyHtml = `
      <html><body>
        <img src="/placeholder.gif" data-src="/img/real-1.jpg">
        <img data-image="/img/real-2.jpg">
        <img data-original="/img/real-3.jpg">
        <img data-lazy-src="/img/real-4.jpg">
        <img data-fallback-image="/img/real-5.jpg">
      </body></html>
    `;
    globalThis.fetch = buildFetchMock({
      'https://lazy.test/': () => mockResponse({ body: lazyHtml }),
      'https://lazy.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://lazy.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://lazy.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://lazy.test/');
    const home = pages[0];
    expect(home.imageUrls).toContain('https://lazy.test/img/real-1.jpg');
    expect(home.imageUrls).toContain('https://lazy.test/img/real-2.jpg');
    expect(home.imageUrls).toContain('https://lazy.test/img/real-3.jpg');
    expect(home.imageUrls).toContain('https://lazy.test/img/real-4.jpg');
    expect(home.imageUrls).toContain('https://lazy.test/img/real-5.jpg');
  });

  it('extracts images from srcset and data-srcset (takes the first URL of each entry)', async () => {
    const html = `
      <html><body>
        <img srcset="/img/a-320.jpg 320w, /img/a-640.jpg 640w, /img/a-1024.jpg 1024w">
        <img data-srcset="/img/b-1x.jpg 1x, /img/b-2x.jpg 2x">
      </body></html>
    `;
    globalThis.fetch = buildFetchMock({
      'https://srcset.test/': () => mockResponse({ body: html }),
      'https://srcset.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://srcset.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://srcset.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://srcset.test/');
    const urls = pages[0].imageUrls;
    expect(urls).toContain('https://srcset.test/img/a-320.jpg');
    expect(urls).toContain('https://srcset.test/img/a-640.jpg');
    expect(urls).toContain('https://srcset.test/img/a-1024.jpg');
    expect(urls).toContain('https://srcset.test/img/b-1x.jpg');
    expect(urls).toContain('https://srcset.test/img/b-2x.jpg');
  });

  it('extracts images from <picture><source srcset>', async () => {
    const html = `
      <html><body>
        <picture>
          <source media="(min-width:800px)" srcset="/img/big.webp">
          <source srcset="/img/small.webp">
          <img src="/img/fallback.jpg">
        </picture>
      </body></html>
    `;
    globalThis.fetch = buildFetchMock({
      'https://picture.test/': () => mockResponse({ body: html }),
      'https://picture.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://picture.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://picture.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://picture.test/');
    const urls = pages[0].imageUrls;
    expect(urls).toContain('https://picture.test/img/big.webp');
    expect(urls).toContain('https://picture.test/img/small.webp');
    expect(urls).toContain('https://picture.test/img/fallback.jpg');
  });

  it('fetches and filters external stylesheets, keeps theme-relevant rules', async () => {
    const html = `
      <html><head>
        <link rel="stylesheet" href="https://static1.squarespace.com/static/site.css">
        <link rel="stylesheet" href="/local.css">
        <style>body { margin: 0; }</style>
      </head><body></body></html>
    `;
    const externalCss = `
      .nav-menu { padding: 1rem; }
      :root { --white-hsl: 30, 100%, 96.47%; --darkAccent-hsl: 19, 84%, 55%; }
      .feature-button { background: blue; }
      body { font-family: 'Inter'; background-color: #FBF26A; }
      [data-section-theme="white"] { --paragraphColor: hsla(var(--black-hsl), 1); }
      .layout-grid-container .item-wrapper { display: grid; }
    `;
    const localCss = `
      :root { --primary: #C8102E; }
      .button { padding: 8px; }
    `;
    globalThis.fetch = buildFetchMock({
      'https://volcano.test/': () => mockResponse({ body: html }),
      'https://volcano.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://volcano.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
      'https://static1.squarespace.com/static/site.css': () =>
        mockResponse({ contentType: 'text/css', body: externalCss }),
      'https://volcano.test/local.css': () =>
        mockResponse({ contentType: 'text/css', body: localCss }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://volcano.test/');
    const signals = pages[0].themeSignals ?? '';

    // Theme-relevant rules survive.
    expect(signals).toContain('--white-hsl');
    expect(signals).toContain('--darkAccent-hsl');
    expect(signals).toContain('data-section-theme');
    expect(signals).toContain('--primary: #C8102E'); // same-origin stylesheet caught
    // Component/layout noise is dropped.
    expect(signals).not.toContain('.nav-menu');
    expect(signals).not.toContain('.feature-button');
    expect(signals).not.toContain('.layout-grid-container');
    expect(signals).not.toContain('.button');
  });

  it('skips external stylesheets from non-allowlisted cross-origin hosts', async () => {
    const html = `
      <html><head>
        <link rel="stylesheet" href="https://random-third-party.example/styles.css">
      </head><body></body></html>
    `;
    let thirdPartyFetched = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://volcano.test/') return mockResponse({ body: html });
      if (url.startsWith('https://random-third-party.example')) {
        thirdPartyFetched = true;
        return mockResponse({ contentType: 'text/css', body: ':root { --x: red; }' });
      }
      return mockResponse({ status: 404 });
    }) as unknown as typeof globalThis.fetch;

    await service.crawl('https://volcano.test/');
    expect(thirdPartyFetched).toBe(false);
  });

  it('skips data: URIs (inline base64 SVGs, tracking pixels)', async () => {
    const html = `
      <html><body>
        <img src="data:image/svg+xml;base64,PHN2Zy8+">
        <img data-src="data:image/gif;base64,R0lGODlh">
        <img src="/img/real.jpg">
      </body></html>
    `;
    globalThis.fetch = buildFetchMock({
      'https://data.test/': () => mockResponse({ body: html }),
      'https://data.test/robots.txt': () => mockResponse({ status: 404 }),
      'https://data.test/sitemap.xml': () => mockResponse({ status: 404 }),
      'https://data.test/sitemap_index.xml': () => mockResponse({ status: 404 }),
    }) as unknown as typeof globalThis.fetch;

    const pages = await service.crawl('https://data.test/');
    const urls = pages[0].imageUrls;
    expect(urls).toContain('https://data.test/img/real.jpg');
    expect(urls.every((u) => !u.startsWith('data:'))).toBe(true);
  });
});
