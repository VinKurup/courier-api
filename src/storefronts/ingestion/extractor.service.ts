import { Injectable, Logger } from '@nestjs/common';
import type { CrawledPage } from './crawler.service';

export interface ExtractedSite {
  brand: { name?: string; tagline?: string };
  about?: { headline?: string; body?: string };
  hours?: Array<{ day: string; open: string; close: string }> | { freeform: string };
  contact: { phone?: string; email?: string; address?: string };
  social: { instagram?: string; facebook?: string; tiktok?: string };
  hero: { imageUrl?: string; headline?: string; subhead?: string };
  gallery: { imageUrls: string[] };
  menuItems?: Array<{
    name: string;
    description?: string;
    priceInCents?: number;
    category?: string;
  }>;
  sourceUrls: string[];
}

const EXTRACTION_MODEL = process.env.INGESTION_MODEL ?? 'anthropic/claude-sonnet-4.5';

const SYSTEM_PROMPT = `You extract structured data about a restaurant from raw web pages.

You'll be given the visible text content from up to 5 pages of a restaurant's existing website (homepage + about/menu/contact-style sub-pages), plus a list of image URLs from those pages.

Your job: produce a JSON object matching the schema below. Be conservative — only fill a field if the source clearly states it. If a field can't be confidently extracted, omit it.

Schema:
{
  "brand": { "name": "Restaurant name (required)", "tagline": "Optional short tagline" },
  "about": { "headline": "Optional", "body": "1-3 paragraph about/story copy if found" },
  "hours": [{ "day": "Mon", "open": "11:00", "close": "21:00" }] OR { "freeform": "Daily 11am-9pm" },
  "contact": { "phone": "...", "email": "...", "address": "..." },
  "social": { "instagram": "https://...", "facebook": "https://...", "tiktok": "https://..." },
  "hero": {
    "imageUrl": "Pick the BEST single image to use as the hero. Prefer og:image, then large interior/food photos. Skip tiny logos.",
    "headline": "Optional override of brand.name",
    "subhead": "Optional short subhead"
  },
  "gallery": { "imageUrls": ["url1", "url2", ...] },
  "menuItems": [
    { "name": "Truffle Fries", "description": "Hand-cut, double-fried", "priceInCents": 1200, "category": "Sides" }
  ],
  "sourceUrls": ["pages you actually used"]
}

Rules:
- Output ONLY valid JSON. No markdown, no preamble, no commentary.
- If you can't determine the restaurant's name, set brand.name to "" — the caller will fall back.
- For prices: parse "$12" → 1200 cents, "12.50" → 1250 cents. Skip items without a clear price.
- For images: image URLs are absolute. Only include URLs that appeared in the source data.
- Don't hallucinate menu items, hours, or testimonials. Empty/missing > made-up.`;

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
        model: EXTRACTION_MODEL,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userMessage },
        ],
        // Force JSON-only output where the provider supports it.
        response_format: { type: 'json_object' },
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(60_000),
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

  private buildUserMessage(pages: CrawledPage[]): string {
    const lines: string[] = [];
    for (const p of pages) {
      lines.push(`=== PAGE: ${p.url} ===`);
      if (p.title) lines.push(`TITLE: ${p.title}`);
      if (p.imageUrls.length > 0) {
        lines.push(`IMAGES: ${p.imageUrls.slice(0, 20).join(' | ')}`);
      }
      lines.push('TEXT:');
      lines.push(p.text);
      lines.push('');
    }
    return lines.join('\n');
  }

  /**
   * Defensive normalization — coerce missing branches into empty objects so
   * downstream mappers can rely on the shape without nullchecks everywhere.
   */
  private normalize(parsed: unknown, pages: CrawledPage[]): ExtractedSite {
    const obj = (parsed ?? {}) as Record<string, unknown>;
    const brand = (obj.brand as { name?: string; tagline?: string }) ?? {};
    const sourceUrls = Array.isArray(obj.sourceUrls)
      ? (obj.sourceUrls as string[])
      : pages.map((p) => p.url);
    return {
      brand: { name: brand.name?.trim() || '', tagline: brand.tagline },
      about: obj.about as ExtractedSite['about'],
      hours: obj.hours as ExtractedSite['hours'],
      contact: (obj.contact as ExtractedSite['contact']) ?? {},
      social: (obj.social as ExtractedSite['social']) ?? {},
      hero: (obj.hero as ExtractedSite['hero']) ?? {},
      gallery: {
        imageUrls: Array.isArray((obj.gallery as { imageUrls?: unknown })?.imageUrls)
          ? ((obj.gallery as { imageUrls: string[] }).imageUrls as string[])
          : [],
      },
      menuItems: Array.isArray(obj.menuItems)
        ? (obj.menuItems as ExtractedSite['menuItems'])
        : undefined,
      sourceUrls,
    };
  }
}
