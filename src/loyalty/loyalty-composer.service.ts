import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoyaltyService, type DraftReward, type LoyaltyDraft } from './loyalty.service';
import { buildLoyaltyComposerSystemPrompt } from 'src/agent/prompts/loyalty.prompt';
import { COMPOSER_MODEL } from 'src/agent/composer-model';
import { LoyaltyEarnMode } from 'src/generated/prisma/client';

// ---------------------------------------------------------------------------
// validateParsedLoyaltyDraft — pure hard validation after parseLLMResponse.
// kimi-k2 can't emit json_object, so the parsed object is untrusted: earn mode
// must be a known enum, earn values sane, and every reward must reference a
// real menu item with a positive point cost. Pure: never mutates its input.
// Exported for unit-testing without the full NestJS module.
// ---------------------------------------------------------------------------

export interface LoyaltyMenuRefs {
  itemIds: Set<string>;
}

export interface LoyaltyDraftValidationError {
  error: string;
  suggestions: string[];
}

/**
 * Hard validation for the parsed loyalty draft (same untrusted-parse posture as
 * the coupon composer — kimi-k2 can't emit json_object). Pure: never mutates
 * its input. Earn mode must be a known enum, earn values sane, and every reward
 * must reference a real menu item with a positive point cost.
 */
export function validateParsedLoyaltyDraft(
  obj: Record<string, unknown>,
  menu: LoyaltyMenuRefs,
): Record<string, unknown> | LoyaltyDraftValidationError {
  const reject = (error: string, suggestions: string[] = []): LoyaltyDraftValidationError => ({ error, suggestions });

  if (obj.earn_mode !== 'PER_DOLLAR' && obj.earn_mode !== 'PER_ORDER') {
    return reject('I can set points per dollar or per order. Which would you like?', [
      '1 point per dollar',
      '10 points per order',
    ]);
  }

  const rate = obj.earn_mode === 'PER_DOLLAR' ? obj.earn_rate_points_per_dollar : obj.earn_points_per_order;
  if (rate != null && (typeof rate !== 'number' || rate < 0)) {
    return reject('The earn rate looks off. Try restating it.', ['1 point per dollar']);
  }

  const rewards = Array.isArray(obj.rewards) ? obj.rewards : [];
  for (const r of rewards) {
    const reward = r as { menu_item_id?: unknown; point_cost?: unknown };
    if (typeof reward.menu_item_id !== 'string' || !menu.itemIds.has(reward.menu_item_id)) {
      return reject("One of the rewards points at an item that isn't on your menu.", []);
    }
    if (typeof reward.point_cost !== 'number' || reward.point_cost <= 0) {
      return reject('Each reward needs a positive point cost.', ['100 points for a free side']);
    }
  }

  return obj; // pure — no mutation needed (no clamping for loyalty)
}

const COMPOSER_TIMEOUT_MS = 30_000;
const FALLBACK_SUBTOTAL_CENTS = 2500; // $25 default when org has no order history

interface ComposerInput {
  prompt: string;
  priorDraftId?: string;
}

interface ComposerSuccess {
  ok: true;
  draft: LoyaltyDraft;
}

interface ComposerError {
  ok: false;
  error: string;
  suggestions: string[];
}

export type ComposerResult = ComposerSuccess | ComposerError;

interface LLMSuccess {
  name: string;
  is_active: boolean;
  earn_mode: 'PER_DOLLAR' | 'PER_ORDER';
  earn_rate_points_per_dollar: number;
  earn_points_per_order: number;
  rewards: Array<{ name: string; menu_item_id: string; point_cost: number }>;
}

interface LLMError {
  error: string;
  suggestions?: string[];
}

const FALLBACK_SUGGESTIONS = ['Set up a simple rewards program', 'Free fries at 100 points, 1 point per dollar'];

@Injectable()
export class LoyaltyComposerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly loyalty: LoyaltyService,
  ) {}

  async compose(organizationId: string, input: ComposerInput): Promise<ComposerResult> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new BadRequestException('OPENROUTER_API_KEY is not configured');

    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');

    const [current, currentRewards, menuItems, priorDraft] = await Promise.all([
      this.loyalty.getProgram(organizationId),
      this.loyalty.listRewards(organizationId),
      this.prisma.menuItem.findMany({
        where: { organizationId, archivedAt: null },
        select: {
          id: true,
          name: true,
          priceInCents: true,
          categories: { select: { category: { select: { name: true } } } },
        },
        take: 200,
      }),
      input.priorDraftId ? this.loyalty.getDraft(input.priorDraftId, organizationId) : Promise.resolve(null),
    ]);

    const menuItemsForPrompt = menuItems.map((m) => ({
      id: m.id,
      name: m.name,
      priceInCents: m.priceInCents,
      categoryNames: m.categories.map((c) => c.category.name),
    }));
    const menuItemIds = new Set(menuItems.map((m) => m.id));

    const systemPrompt = buildLoyaltyComposerSystemPrompt({
      current: {
        name: current.name,
        isActive: current.isActive,
        earnMode: current.earnMode,
        earnRatePointsPerDollar: current.earnRatePointsPerDollar,
        earnPointsPerOrder: current.earnPointsPerOrder,
        rewards: currentRewards
          .filter((r) => r.menuItemId !== null)
          .map((r) => ({ name: r.name, menuItemId: r.menuItemId!, pointCost: r.pointCost })),
      },
      menuItems: menuItemsForPrompt,
      priorDraft: priorDraft
        ? {
            name: priorDraft.name,
            isActive: priorDraft.isActive,
            earnMode: priorDraft.earnMode,
            earnRatePointsPerDollar: priorDraft.earnRatePointsPerDollar,
            earnPointsPerOrder: priorDraft.earnPointsPerOrder,
            rewards: priorDraft.rewards,
          }
        : undefined,
    });

    const llmResponse = await this.callLLM(apiKey, systemPrompt, prompt);
    const parsed = this.parseLLMResponse(llmResponse);

    if ('error' in parsed) {
      return { ok: false, error: parsed.error, suggestions: parsed.suggestions ?? FALLBACK_SUGGESTIONS };
    }

    // Hard-validate the parsed draft before consuming it.
    // Build LoyaltyMenuRefs from the data already loaded above — no new DB queries.
    const loyaltyMenuRefs: LoyaltyMenuRefs = { itemIds: menuItemIds };
    const validated = validateParsedLoyaltyDraft(parsed as unknown as Record<string, unknown>, loyaltyMenuRefs);
    if ('error' in validated && typeof validated.error === 'string') {
      const err = validated as LoyaltyDraftValidationError;
      return { ok: false, error: err.error, suggestions: err.suggestions };
    }

    const validation = this.validate(parsed, menuItemIds);
    if (validation) {
      return { ok: false, error: validation.error, suggestions: validation.suggestions };
    }

    const rewards: DraftReward[] = parsed.rewards.map((r) => ({
      name: r.name.slice(0, 80),
      menuItemId: r.menu_item_id,
      pointCost: r.point_cost,
    }));

    const riskFlags = await this.computeRiskFlags(organizationId, parsed, rewards);

    const draft = await this.loyalty.createDraft(organizationId, {
      name: parsed.name.slice(0, 60),
      isActive: parsed.is_active,
      earnMode: parsed.earn_mode === 'PER_ORDER' ? LoyaltyEarnMode.PER_ORDER : LoyaltyEarnMode.PER_DOLLAR,
      earnRatePointsPerDollar: parsed.earn_rate_points_per_dollar,
      earnPointsPerOrder: parsed.earn_points_per_order,
      rewards,
      riskFlags,
    });

    return { ok: true, draft };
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
        model: COMPOSER_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        // kimi-k2's OpenRouter providers don't support json_object response_format;
        // rely on the system prompt's JSON-only instruction and recover wrapped output.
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

  private parseLLMResponse(raw: string): LLMSuccess | LLMError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return { error: this.fallbackError() };
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        return { error: this.fallbackError() };
      }
    }

    if (!parsed || typeof parsed !== 'object') return { error: this.fallbackError() };

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return {
        error: obj.error,
        suggestions: Array.isArray(obj.suggestions) ? obj.suggestions.filter((s) => typeof s === 'string') : [],
      };
    }

    if (
      typeof obj.name !== 'string' ||
      typeof obj.is_active !== 'boolean' ||
      (obj.earn_mode !== 'PER_DOLLAR' && obj.earn_mode !== 'PER_ORDER') ||
      typeof obj.earn_rate_points_per_dollar !== 'number' ||
      typeof obj.earn_points_per_order !== 'number' ||
      !Array.isArray(obj.rewards)
    ) {
      return { error: this.fallbackError() };
    }

    for (const r of obj.rewards) {
      if (
        !r ||
        typeof r !== 'object' ||
        typeof (r as Record<string, unknown>).name !== 'string' ||
        typeof (r as Record<string, unknown>).menu_item_id !== 'string' ||
        typeof (r as Record<string, unknown>).point_cost !== 'number'
      ) {
        return { error: this.fallbackError() };
      }
    }

    return obj as unknown as LLMSuccess;
  }

  /**
   * Server-side guardrails. The LLM produces structured output; this is the
   * second line of defense — anything out of range, duplicates, or unknown
   * menu item IDs bounces back as an error to the operator.
   */
  private validate(v: LLMSuccess, menuItemIds: Set<string>): { error: string; suggestions: string[] } | null {
    if (!v.name.trim()) {
      return { error: 'Program name cannot be empty.', suggestions: FALLBACK_SUGGESTIONS };
    }
    if (
      !Number.isInteger(v.earn_rate_points_per_dollar) ||
      v.earn_rate_points_per_dollar < 0 ||
      v.earn_rate_points_per_dollar > 100
    ) {
      return { error: 'Earn rate must be 0–100 points per dollar.', suggestions: FALLBACK_SUGGESTIONS };
    }
    if (!Number.isInteger(v.earn_points_per_order) || v.earn_points_per_order < 1 || v.earn_points_per_order > 1000) {
      return { error: 'Earn-per-order must be between 1 and 1000 points.', suggestions: FALLBACK_SUGGESTIONS };
    }

    const seenMenuItemIds = new Set<string>();
    for (const r of v.rewards) {
      if (!r.name.trim()) {
        return { error: 'Every reward needs a name.', suggestions: FALLBACK_SUGGESTIONS };
      }
      if (!Number.isInteger(r.point_cost) || r.point_cost < 1) {
        return { error: `Reward "${r.name}" needs a positive point cost.`, suggestions: FALLBACK_SUGGESTIONS };
      }
      if (!menuItemIds.has(r.menu_item_id)) {
        return {
          error: `Reward "${r.name}" references a menu item that's not on the menu.`,
          suggestions: FALLBACK_SUGGESTIONS,
        };
      }
      if (seenMenuItemIds.has(r.menu_item_id)) {
        return {
          error: `Reward "${r.name}" duplicates another reward for the same menu item.`,
          suggestions: FALLBACK_SUGGESTIONS,
        };
      }
      seenMenuItemIds.add(r.menu_item_id);
    }

    return null;
  }

  /**
   * Risk flags surface as amber chips on the draft card. None are blocking —
   * operator can confirm anyway. Hard caps are deliberately avoided
   * (RBAC + confirm steps + audit logs are the safety model).
   */
  private async computeRiskFlags(
    organizationId: string,
    parsed: LLMSuccess,
    rewards: DraftReward[],
  ): Promise<string[]> {
    const flags: string[] = [];
    if (rewards.length === 0) return flags;

    const recentMedianSubtotalCents = await this.getMedianRecentSubtotalCents(organizationId);
    const typicalSubtotalDollars = Math.max(1, Math.floor(recentMedianSubtotalCents / 100));

    const pointsPerTypicalOrder =
      parsed.earn_mode === 'PER_ORDER'
        ? parsed.earn_points_per_order
        : typicalSubtotalDollars * parsed.earn_rate_points_per_dollar;

    for (const r of rewards) {
      if (pointsPerTypicalOrder > 0 && r.pointCost <= pointsPerTypicalOrder) {
        flags.push(
          `"${r.name}" is redeemable in one typical order (~${typicalSubtotalDollars} subtotal). Customers will redeem on first visit.`,
        );
      }
      if (r.pointCost > 50_000) {
        flags.push(`"${r.name}" costs ${r.pointCost.toLocaleString()} pts — likely a typo.`);
      }
    }

    return flags;
  }

  private async getMedianRecentSubtotalCents(organizationId: string): Promise<number> {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const orders = await this.prisma.order.findMany({
      where: { restaurant: { organizationId }, status: 'DELIVERED', createdAt: { gte: since } },
      select: { subtotalInCents: true },
      take: 200,
    });
    if (orders.length === 0) return FALLBACK_SUBTOTAL_CENTS;
    const sorted = orders.map((o) => o.subtotalInCents).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  private fallbackError(): string {
    return "I couldn't turn that into a rewards program. Could you say it a different way?";
  }
}
