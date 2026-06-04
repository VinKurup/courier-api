import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { NEWSLETTER_MODEL } from 'src/agent/composer-model';
import { buildNewsletterComposerSystemPrompt } from 'src/agent/prompts/newsletter.prompt';

const COMPOSER_TIMEOUT_MS = 30_000;
const DRAFT_TTL_MS = 10 * 60 * 1000;
const DRAFT_KEY_PREFIX = 'newsletter-draft:';
const MAX_SUBJECT_CHARS = 120;
const MAX_BODY_BYTES = 50_000;

const ALLOWED_HTML_TAGS = new Set([
  'p', 'h2', 'h3', 'a', 'strong', 'em', 'ul', 'ol', 'li', 'br',
]);

export interface NewsletterDraft {
  draftId: string;
  organizationId: string;
  subject: string;
  bodyText: string;
  bodyHtml: string;
  promptUsed: string;
}

interface ComposerInput {
  prompt: string;
  priorDraftId?: string;
}

interface ComposerSuccess {
  ok: true;
  draft: NewsletterDraft;
}

interface ComposerError {
  ok: false;
  error: string;
  suggestions: string[];
}

export type NewsletterComposerResult = ComposerSuccess | ComposerError;

interface LLMSuccess {
  subject?: string;
  body_text?: string;
  body_html?: string;
}

interface LLMError {
  error: string;
  suggestions?: string[];
}

@Injectable()
export class NewsletterComposerService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async compose(organizationId: string, input: ComposerInput): Promise<NewsletterComposerResult> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new BadRequestException('OPENROUTER_API_KEY is not configured');
    }

    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');

    const [org, restaurant, activeCoupons, priorDraft] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { brandProfile: true },
      }),
      // The "from" name uses the first restaurant under the org. Most orgs in
      // the pilot have exactly one restaurant; if there's none, fall back to a
      // generic name and continue rather than blocking the compose call.
      this.prisma.restaurant.findFirst({
        where: { organizationId },
        select: { name: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.coupon.findMany({
        where: {
          organizationId,
          isActive: true,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        select: { code: true, description: true, discountType: true, discountValue: true },
        take: 10,
      }),
      input.priorDraftId ? this.getDraft(input.priorDraftId, organizationId) : Promise.resolve(null),
    ]);

    const brandVoice = extractBrandVoice(org?.brandProfile);
    const restaurantName = restaurant?.name ?? 'Your restaurant';

    const systemPrompt = buildNewsletterComposerSystemPrompt({
      todayIso: new Date().toISOString().slice(0, 10),
      restaurantName,
      brandVoice,
      activeCoupons: activeCoupons.map((c) => ({
        code: c.code,
        description: c.description ?? describeCoupon(c.discountType, c.discountValue),
      })),
      priorDraft: priorDraft
        ? { subject: priorDraft.subject, bodyText: priorDraft.bodyText, bodyHtml: priorDraft.bodyHtml }
        : undefined,
    });

    const llmResponse = await this.callLLM(apiKey, systemPrompt, prompt);
    const parsed = this.parseLLMResponse(llmResponse);

    if ('error' in parsed) {
      return { ok: false, error: parsed.error, suggestions: parsed.suggestions ?? [] };
    }

    const subject = (parsed.subject ?? '').trim();
    const bodyText = (parsed.body_text ?? '').trim();
    const bodyHtml = (parsed.body_html ?? '').trim();

    if (!subject || !bodyText || !bodyHtml) {
      return {
        ok: false,
        error: "I couldn't draft a complete newsletter. Could you say it a different way?",
        suggestions: defaultSuggestions(restaurantName),
      };
    }

    if (subject.length > MAX_SUBJECT_CHARS) {
      return {
        ok: false,
        error: 'The subject came out too long. Try giving me the angle in one short sentence.',
        suggestions: defaultSuggestions(restaurantName),
      };
    }

    if (Buffer.byteLength(bodyHtml, 'utf8') > MAX_BODY_BYTES || Buffer.byteLength(bodyText, 'utf8') > MAX_BODY_BYTES) {
      return {
        ok: false,
        error: 'The newsletter came out too long. Try a shorter prompt.',
        suggestions: defaultSuggestions(restaurantName),
      };
    }

    const htmlIssue = scanHtmlForDisallowed(bodyHtml);
    if (htmlIssue) {
      return {
        ok: false,
        error: `The draft included disallowed HTML (${htmlIssue}). Try rephrasing without referencing layout or images.`,
        suggestions: defaultSuggestions(restaurantName),
      };
    }

    const draft: NewsletterDraft = {
      draftId: randomBytes(12).toString('hex'),
      organizationId,
      subject,
      bodyText,
      bodyHtml,
      promptUsed: prompt,
    };
    await this.cache.set(DRAFT_KEY_PREFIX + draft.draftId, draft, DRAFT_TTL_MS);

    return { ok: true, draft };
  }

  async getDraft(draftId: string, organizationId: string): Promise<NewsletterDraft | null> {
    const draft = await this.cache.get<NewsletterDraft>(DRAFT_KEY_PREFIX + draftId);
    if (!draft) return null;
    if (draft.organizationId !== organizationId) {
      throw new ForbiddenException('Draft does not belong to this organization');
    }
    return draft;
  }

  async deleteDraft(draftId: string): Promise<void> {
    await this.cache.del(DRAFT_KEY_PREFIX + draftId);
  }

  private async callLLM(apiKey: string, systemPrompt: string, userPrompt: string): Promise<string> {
    const signal = AbortSignal.timeout(COMPOSER_TIMEOUT_MS);
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: NEWSLETTER_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        // Newsletter copy benefits from a touch more warmth than the strictly
        // schema-translation promo composer; still low enough to keep JSON valid.
        temperature: 0.5,
        max_tokens: 1800,
      }),
      signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`OpenRouter API error: ${response.status} - ${errorText}`);
    }

    const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error('OpenRouter returned no content');
    return content;
  }

  private parseLLMResponse(raw: string): LLMSuccess | LLMError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return fallbackError();
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        return fallbackError();
      }
    }
    if (!parsed || typeof parsed !== 'object') return fallbackError();

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return {
        error: obj.error,
        suggestions: Array.isArray(obj.suggestions) ? obj.suggestions.filter((s) => typeof s === 'string') : [],
      };
    }
    return obj as LLMSuccess;
  }
}

function fallbackError(): LLMError {
  return {
    error: "I couldn't turn that into a newsletter. Could you say it a different way?",
    suggestions: defaultSuggestions('your spot'),
  };
}

function defaultSuggestions(restaurantName: string): string[] {
  return [
    `New fall menu is live at ${restaurantName} — invite people to come try it`,
    'Tell our regulars about this weekend\'s special',
    'Thank our customers for a great month and tease what\'s coming next',
  ];
}

function extractBrandVoice(brandProfile: unknown): string | null {
  if (!brandProfile || typeof brandProfile !== 'object') return null;
  const voice = (brandProfile as Record<string, unknown>).voice;
  if (typeof voice === 'string' && voice.trim().length > 0) return voice.trim();
  const tone = (brandProfile as Record<string, unknown>).tone;
  if (typeof tone === 'string' && tone.trim().length > 0) return tone.trim();
  return null;
}

function describeCoupon(discountType: string, discountValue: number): string {
  if (discountType === 'PERCENTAGE') return `${discountValue}% off`;
  if (discountType === 'FIXED_AMOUNT') return `$${(discountValue / 100).toFixed(2)} off`;
  if (discountType === 'BOGO') return discountValue === 100 ? 'free item with order' : `${discountValue}% off the second item`;
  return 'discount';
}

/**
 * Strip-and-scan HTML for tags / attributes outside the allowlist. Returns
 * the first offender as a short string, or null if clean. Not a sanitizer —
 * the agent must produce safe output; this is a defense-in-depth gate so a
 * misbehaving model doesn't ship a `<script>` to recipients.
 */
function scanHtmlForDisallowed(html: string): string | null {
  // Reject any tag whose name isn't in the allowlist.
  const tagRegex = /<\/?\s*([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    if (!ALLOWED_HTML_TAGS.has(tag)) {
      return `<${tag}>`;
    }
  }
  // Reject inline event handlers and javascript: URLs even on allowed tags.
  if (/\son[a-zA-Z]+\s*=/.test(html)) return 'inline event handler';
  if (/javascript\s*:/i.test(html)) return 'javascript: URL';
  if (/<!--/.test(html)) return 'HTML comment';
  return null;
}
