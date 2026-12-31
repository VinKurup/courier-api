import { Injectable, Logger } from '@nestjs/common';
import { CAPABLE_REQUEST } from 'src/agent/composer-model';
import type { CrawledPage } from 'src/storefronts/ingestion/crawler.service';

export interface ExtractedMenu {
  categories: Array<{
    name: string;
    items: Array<{
      name: string;
      description?: string;
      priceInCents?: number;
    }>;
  }>;
}

export type MenuExtractionInput =
  | { kind: 'text'; pages: CrawledPage[] }
  | { kind: 'pdf'; dataUrl: string }
  | { kind: 'image'; dataUrl: string };

const MENU_MODELS = process.env.MENU_INGESTION_MODEL
  ? [process.env.MENU_INGESTION_MODEL, ...CAPABLE_REQUEST.models]
  : CAPABLE_REQUEST.models;

const SYSTEM_PROMPT = `You extract a restaurant menu into structured JSON.

You'll be given either:
- The visible text from one or more menu pages (HTML-crawled), OR
- A PDF menu, OR
- A photo of a menu.

Your job: produce a JSON object matching the schema below. Prices and names must come directly from the source — do not invent items.

Schema:
{
  "categories": [
    {
      "name": "Appetizers",
      "items": [
        { "name": "Truffle Fries", "description": "Hand-cut, double-fried", "priceInCents": 1200 }
      ]
    }
  ]
}

Rules:
- Output ONLY valid JSON. No markdown fences, no preamble, no commentary.
- For prices: parse "$12" → 1200 cents, "12.50" → 1250 cents. If an item has no clear price, omit priceInCents (do NOT skip the item).
- Preserve the source's category ordering. If the menu has no explicit categories, create a single category named "Menu".
- Keep item names short — strip leading bullets, numbers, or section labels.
- Skip non-menu content: hours, addresses, marketing copy, "ask your server", allergen legends.
- If you can't read the source (blurry image, scanned PDF with no OCR), return { "categories": [] }.`;

interface ORContentPart {
  type: 'text' | 'image_url' | 'file';
  text?: string;
  image_url?: { url: string };
  file?: { filename: string; file_data: string };
}

@Injectable()
export class MenuExtractorService {
  private readonly logger = new Logger(MenuExtractorService.name);

  async extract(input: MenuExtractionInput): Promise<ExtractedMenu> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is not configured');

    const userContent = this.buildUserContent(input);

    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        ...CAPABLE_REQUEST,
        models: MENU_MODELS,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
      }),
      // PDFs/images take longer than text; give the upstream room.
      signal: AbortSignal.timeout(120_000),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`OpenRouter ${res.status}: ${text.slice(0, 500)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty menu extraction response');

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsonFence(content));
    } catch (err) {
      this.logger.warn(`Menu extraction JSON parse failed: ${(err as Error).message}`);
      throw new Error('Menu extractor returned invalid JSON');
    }
    return this.normalize(parsed);
  }

  private buildUserContent(input: MenuExtractionInput): string | ORContentPart[] {
    if (input.kind === 'text') {
      const lines: string[] = [];
      for (const p of input.pages) {
        lines.push(`=== PAGE: ${p.url} ===`);
        if (p.title) lines.push(`TITLE: ${p.title}`);
        lines.push('TEXT:');
        lines.push(p.text);
        lines.push('');
      }
      return lines.join('\n');
    }
    if (input.kind === 'image') {
      return [
        { type: 'text', text: 'Extract the menu from this image.' },
        { type: 'image_url', image_url: { url: input.dataUrl } },
      ];
    }
    // pdf
    return [
      { type: 'text', text: 'Extract the menu from this PDF.' },
      {
        type: 'file',
        file: { filename: 'menu.pdf', file_data: input.dataUrl },
      },
    ];
  }

  private normalize(parsed: unknown): ExtractedMenu {
    const obj = (parsed ?? {}) as { categories?: unknown };
    if (!Array.isArray(obj.categories)) return { categories: [] };
    const categories: ExtractedMenu['categories'] = [];
    for (const c of obj.categories) {
      const cat = c as { name?: unknown; items?: unknown };
      if (typeof cat.name !== 'string' || !cat.name.trim()) continue;
      const items: ExtractedMenu['categories'][number]['items'] = [];
      if (Array.isArray(cat.items)) {
        for (const it of cat.items) {
          const item = it as { name?: unknown; description?: unknown; priceInCents?: unknown };
          if (typeof item.name !== 'string' || !item.name.trim()) continue;
          const description =
            typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined;
          const priceInCents =
            typeof item.priceInCents === 'number' && item.priceInCents >= 0 ? Math.round(item.priceInCents) : undefined;
          items.push({ name: item.name.trim(), description, priceInCents });
        }
      }
      categories.push({ name: cat.name.trim(), items });
    }
    return { categories };
  }
}

// Mirror of the storefront extractor's defensive fence-stripper. Some
// providers ignore `response_format: json_object` and wrap in markdown.
function stripJsonFence(raw: string): string {
  const s = raw.trim();
  const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first !== -1 && last > first) return s.slice(first, last + 1);
  return s;
}
