import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { CouponsService, type CouponDraft } from './coupons.service';
import { buildPromoComposerSystemPrompt } from 'src/agent/prompts/promo.prompt';
import { COMPOSER_MODEL } from 'src/agent/composer-model';
import type { DiscountType } from 'src/generated/prisma/client';

const COMPOSER_TIMEOUT_MS = 30_000;

interface ComposerInput {
  prompt: string;
  priorDraftId?: string;
}

interface ComposerSuccess {
  ok: true;
  draft: CouponDraft;
}

interface ComposerError {
  ok: false;
  error: string;
  suggestions: string[];
}

export type ComposerResult = ComposerSuccess | ComposerError;

interface LLMSuccess {
  code?: string;
  description?: string;
  discount_type: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO';
  discount_value: number;
  min_order_in_cents?: number | null;
  max_usages?: number | null;
  per_customer_limit?: number | null;
  item_restrictions?: { menu_item_ids?: string[]; category_ids?: string[] } | null;
  free_item?: { menu_item_id: string; quantity?: number } | null;
  customer_eligibility?: {
    require_member?: boolean;
    first_order_only?: boolean;
    min_lifetime_orders?: number;
    min_loyalty_points?: number;
  } | null;
  starts_at?: string | null;
  expires_at?: string | null;
}

interface LLMError {
  error: string;
  suggestions?: string[];
}

@Injectable()
export class CouponComposerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly couponsService: CouponsService,
  ) {}

  async compose(organizationId: string, input: ComposerInput): Promise<ComposerResult> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new BadRequestException('OPENROUTER_API_KEY is not configured');
    }

    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');

    // Load the org's menu so the LLM can resolve item/category names → IDs.
    // Categories included via the join table — one query, denormalized in code.
    const [menuItems, menuCategories, priorDraft] = await Promise.all([
      this.prisma.menuItem.findMany({
        where: { organizationId, archivedAt: null },
        select: {
          id: true,
          name: true,
          categories: { select: { category: { select: { name: true } } } },
        },
        take: 200,
      }),
      this.prisma.menuCategory.findMany({
        where: { restaurant: { organizationId } },
        select: { id: true, name: true },
        take: 50,
      }),
      input.priorDraftId ? this.couponsService.getDraft(input.priorDraftId, organizationId) : Promise.resolve(null),
    ]);

    const systemPrompt = buildPromoComposerSystemPrompt({
      todayIso: new Date().toISOString().slice(0, 10),
      menuItems: menuItems.map((m) => ({
        id: m.id,
        name: m.name,
        categoryNames: m.categories.map((c) => c.category.name),
      })),
      menuCategories,
      priorDraft: priorDraft
        ? {
            code: priorDraft.code,
            discountType: priorDraft.discountType,
            discountValue: priorDraft.discountValue,
            minOrderInCents: priorDraft.minOrderInCents,
            maxUsages: priorDraft.maxUsages,
            perCustomerLimit: priorDraft.perCustomerLimit,
            itemRestrictions: priorDraft.itemRestrictions,
            freeItem: priorDraft.freeItem,
            customerEligibility: priorDraft.customerEligibility,
            startsAt: priorDraft.startsAt,
            expiresAt: priorDraft.expiresAt,
          }
        : undefined,
    });

    const llmResponse = await this.callLLM(apiKey, systemPrompt, prompt);
    const parsed = this.parseLLMResponse(llmResponse, priorDraft);

    if ('error' in parsed) {
      return {
        ok: false,
        error: parsed.error,
        suggestions: parsed.suggestions ?? [],
      };
    }

    // Default to unlimited per customer (null). The prompt only asks the LLM
    // to set this when the operator explicitly says "one per customer" or
    // "first-time only" — most codes (SUMMER25, free-shipping) are reusable.
    const perCustomerLimit = parsed.per_customer_limit ?? null;

    const draft = await this.couponsService.createDraft(organizationId, {
      updateOfCouponId: priorDraft?.updateOfCouponId,
      code: parsed.code,
      description: parsed.description,
      discountType: parsed.discount_type as DiscountType,
      discountValue: parsed.discount_value,
      minOrderInCents: parsed.min_order_in_cents ?? null,
      maxUsages: parsed.max_usages ?? null,
      perCustomerLimit,
      itemRestrictions: parsed.item_restrictions
        ? {
            menuItemIds: parsed.item_restrictions.menu_item_ids,
            categoryIds: parsed.item_restrictions.category_ids,
          }
        : null,
      freeItem: parsed.free_item
        ? {
            menuItemId: parsed.free_item.menu_item_id,
            quantity: parsed.free_item.quantity ?? 1,
          }
        : null,
      customerEligibility: parsed.customer_eligibility
        ? {
            requireMember: parsed.customer_eligibility.require_member || undefined,
            firstOrderOnly: parsed.customer_eligibility.first_order_only || undefined,
            minLifetimeOrders: parsed.customer_eligibility.min_lifetime_orders ?? undefined,
            minLoyaltyPoints: parsed.customer_eligibility.min_loyalty_points ?? undefined,
          }
        : null,
      startsAt: parsed.starts_at ?? null,
      expiresAt: parsed.expires_at ?? null,
    });

    return { ok: true, draft };
  }

  /** Single-shot OpenRouter call with JSON-mode response. No streaming, no tools. */
  private async callLLM(apiKey: string, systemPrompt: string, userPrompt: string): Promise<string> {
    const signal = AbortSignal.timeout(COMPOSER_TIMEOUT_MS);
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: COMPOSER_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        // No response_format: kimi-k2's OpenRouter providers don't support
        // json_object. The system prompt demands JSON-only and parseLLMResponse
        // recovers wrapped/prose output, so we rely on prompting.
        temperature: 0.2,
        max_tokens: 1024,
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

  private parseLLMResponse(raw: string, priorDraft?: CouponDraft | null): LLMSuccess | LLMError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // The LLM should be in JSON mode but might wrap in ``` or add prose.
      // Try to recover by extracting the first {...} block.
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) {
        return {
          error: "I couldn't turn that into a promo. Could you say it a different way?",
          suggestions: ['20% off orders over $30 this weekend', 'Free fries with any large order'],
        };
      }
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        return {
          error: "I couldn't turn that into a promo. Could you say it a different way?",
          suggestions: ['20% off orders over $30 this weekend', 'Free fries with any large order'],
        };
      }
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        error: "I couldn't turn that into a promo. Could you say it a different way?",
        suggestions: ['20% off orders over $30 this weekend', 'Free fries with any large order'],
      };
    }

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return {
        error: obj.error,
        suggestions: Array.isArray(obj.suggestions) ? obj.suggestions.filter((s) => typeof s === 'string') : [],
      };
    }

    const hasValidDiscount =
      typeof obj.discount_type === 'string' &&
      ['PERCENTAGE', 'FIXED_AMOUNT', 'BOGO'].includes(obj.discount_type) &&
      typeof obj.discount_value === 'number';

    if (!hasValidDiscount) {
      // Editing an existing coupon: the operator described a change ("limit 1
      // per customer"), not a fresh discount. Carry the prior discount forward
      // so the edit doesn't get rejected for lacking a % / $ the user never
      // needed to restate. Only applies when a prior draft is in context — a
      // genuinely new promo with no discount still gets the clarifying error.
      if (priorDraft) {
        obj.discount_type = priorDraft.discountType;
        obj.discount_value = priorDraft.discountValue;
      } else {
        return {
          error: 'I need a clearer discount. Try naming the % off or $ off.',
          suggestions: ['20% off orders over $30', '$5 off any order'],
        };
      }
    }

    return obj as unknown as LLMSuccess;
  }
}
