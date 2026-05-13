import { ExtractorService } from './extractor.service';
import type { CrawledPage } from './crawler.service';

function page(url: string, textLen: number, title = ''): CrawledPage {
  return {
    url,
    title,
    text: 'x'.repeat(textLen),
    imageUrls: [],
  };
}

describe('ExtractorService.allocateBudget', () => {
  let service: ExtractorService;

  beforeEach(() => {
    service = new ExtractorService();
  });

  it('returns full text length when total fits in the budget', () => {
    const pages = [
      page('https://r.test/', 1000),
      page('https://r.test/about', 2000),
    ];
    const allocs = service.allocateBudget(pages);
    expect(allocs).toEqual([1000, 2000]);
  });

  it('returns empty array for no pages', () => {
    expect(service.allocateBudget([])).toEqual([]);
  });

  it('sums to at most the total budget (150k)', () => {
    // 10 pages of 100k chars each = 1M chars wanted, well over budget.
    const pages = Array.from({ length: 10 }, (_, i) =>
      page(`https://r.test/p${i}`, 100_000),
    );
    const allocs = service.allocateBudget(pages);
    const total = allocs.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(150_000);
    // Every page gets at least the floor (3k).
    for (const a of allocs) expect(a).toBeGreaterThanOrEqual(3_000);
  });

  it('caps a single runaway non-menu page at the per-page ceiling (60k)', () => {
    const pages = [page('https://r.test/', 5_000_000)];
    const allocs = service.allocateBudget(pages);
    expect(allocs[0]).toBeLessThanOrEqual(60_000);
  });

  it('caps menu-shaped pages hard regardless of length', () => {
    // A 200k-char menu page should still be capped at MENU_PAGE_TEXT_CAP_CHARS (1500).
    const pages = [
      page('https://r.test/', 50_000),
      page('https://r.test/menu', 200_000),
    ];
    const allocs = service.allocateBudget(pages);
    expect(allocs[1]).toBeLessThanOrEqual(1_500);
    // Non-menu page gets its full content.
    expect(allocs[0]).toBe(50_000);
  });

  it('caps menu pages detected by price-pattern density even when path is innocent', () => {
    // Path doesn't contain any menu keyword, but content has many $NN prices.
    const dollarsy: CrawledPage = {
      url: 'https://r.test/our-eats',
      title: 'Our Eats',
      text: ('Pizza $12 Salad $8 Pasta $15 Wine $9 Beer $6 Bread $4 Dessert $7 ').repeat(50),
      imageUrls: [],
    };
    const allocs = service.allocateBudget([dollarsy]);
    expect(allocs[0]).toBeLessThanOrEqual(1_500);
  });

  it('caps Saigon-Taste-style category pages (/appetizers, /dinners) via path match', () => {
    // Pages with no inline prices (e.g. menu via PDF), only the path signals.
    const appetizers: CrawledPage = {
      url: 'https://r.test/appetizers',
      title: 'Appetizers',
      text: 'x'.repeat(100_000),
      imageUrls: [],
    };
    const dinners: CrawledPage = {
      url: 'https://r.test/dinners',
      title: 'Dinners',
      text: 'x'.repeat(100_000),
      imageUrls: [],
    };
    const allocs = service.allocateBudget([appetizers, dinners]);
    expect(allocs[0]).toBeLessThanOrEqual(1_500);
    expect(allocs[1]).toBeLessThanOrEqual(1_500);
  });

  it('does not flag innocent pages with one or two prices as menus', () => {
    // An about page that mentions "starting at $10" once. Should NOT be capped.
    const about: CrawledPage = {
      url: 'https://r.test/about',
      title: 'About Us',
      text: 'We opened in 2015. Our chef trained in Paris. Catering starts at $500. ' + 'x'.repeat(50_000),
      imageUrls: [],
    };
    const allocs = service.allocateBudget([about]);
    expect(allocs[0]).toBeGreaterThan(1_500);
  });

  it('non-menu pages keep their full content under budget pressure', () => {
    // One large menu page + one large about page. About should win the budget.
    const pages = [
      page('https://r.test/about', 100_000),
      page('https://r.test/menu', 100_000),
    ];
    const allocs = service.allocateBudget(pages);
    expect(allocs[1]).toBeLessThanOrEqual(1_500);
    expect(allocs[0]).toBeGreaterThan(allocs[1]);
  });
});
