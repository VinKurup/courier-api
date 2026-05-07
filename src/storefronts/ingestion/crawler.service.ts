import { Injectable, Logger } from '@nestjs/common';
import * as cheerio from 'cheerio';

export interface CrawledPage {
  url: string;
  title: string;
  text: string;
  imageUrls: string[];
}

const PAGE_TIMEOUT_MS = 8000;
const MAX_PAGES = 5; // homepage + 4 heuristic-matched links
const MAX_TEXT_CHARS = 30_000; // truncate per page so the LLM call doesn't blow up

const RELEVANT_PATH_RE = /(about|menu|food|contact|hours|location|visit|reservation)/i;

const USER_AGENT =
  'RunYourTable-Ingestion/1.0 (+https://runyourtable.com; we re-host content for the restaurant who pasted the URL)';

@Injectable()
export class CrawlerService {
  private readonly logger = new Logger(CrawlerService.name);

  /**
   * Crawl a restaurant's existing site. Fetches the homepage plus up to 4
   * additional internal pages whose path/text matches /about|menu|contact|.../.
   *
   * Returns a sparse, normalized representation suitable for LLM extraction.
   * Failures on individual pages are swallowed (we log and skip) so the caller
   * still gets whatever could be fetched.
   */
  async crawl(rawUrl: string): Promise<CrawledPage[]> {
    const homeUrl = this.normalizeUrl(rawUrl);
    if (!homeUrl) throw new Error('Invalid URL');

    const home = await this.fetchPage(homeUrl);
    if (!home) throw new Error(`Could not fetch ${homeUrl}`);

    const linksToCrawl = this.pickRelevantLinks(home.url, home.html, MAX_PAGES - 1);

    const subPages = await Promise.all(
      linksToCrawl.map((url) =>
        this.fetchPage(url).catch((err) => {
          this.logger.warn(`Skipping ${url}: ${(err as Error).message}`);
          return null;
        }),
      ),
    );

    return [home, ...subPages.filter((p): p is FetchedPage => p !== null)].map((p) =>
      this.parse(p),
    );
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

  private pickRelevantLinks(baseUrl: string, html: string, max: number): string[] {
    const $ = cheerio.load(html);
    const base = new URL(baseUrl);
    const candidates = new Map<string, number>(); // url -> score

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
      // Skip homepage / fragments / non-page assets.
      if (abs.pathname === '/' || abs.pathname === '' || /\.(pdf|jpg|jpeg|png|webp|gif|svg|mp4|zip)$/i.test(abs.pathname)) {
        return;
      }
      const text = ($(el).text() || '').trim();
      let score = 0;
      if (RELEVANT_PATH_RE.test(abs.pathname)) score += 5;
      if (RELEVANT_PATH_RE.test(text)) score += 3;
      if (score === 0) return;
      // Strip query/hash for dedup.
      abs.search = '';
      abs.hash = '';
      const key = abs.toString();
      candidates.set(key, Math.max(candidates.get(key) ?? 0, score));
    });

    return [...candidates.entries()]
      .sort(([, a], [, b]) => b - a)
      .slice(0, max)
      .map(([url]) => url);
  }

  private parse(p: FetchedPage): CrawledPage {
    const $ = cheerio.load(p.html);

    // Strip non-content noise so the LLM sees real copy.
    $('script, style, noscript, svg').remove();

    const title = ($('title').first().text() || '').trim();

    // Concatenate visible text in DOM order; collapse whitespace.
    let text = $('body').text().replace(/\s+/g, ' ').trim();
    if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS);

    const imageUrls = new Set<string>();
    $('img[src]').each((_, el) => {
      const src = $(el).attr('src');
      if (!src) return;
      try {
        const abs = new URL(src, p.url).toString();
        // Skip data URIs, tracking pixels, tiny logos.
        if (abs.startsWith('data:')) return;
        imageUrls.add(abs);
      } catch {
        /* ignore */
      }
    });

    // Also pull og:image — usually the best hero candidate.
    const ogImage = $('meta[property="og:image"]').attr('content');
    if (ogImage) {
      try {
        imageUrls.add(new URL(ogImage, p.url).toString());
      } catch {
        /* ignore */
      }
    }

    return {
      url: p.url,
      title,
      text,
      imageUrls: [...imageUrls].slice(0, 30),
    };
  }
}

interface FetchedPage {
  url: string;
  html: string;
}
