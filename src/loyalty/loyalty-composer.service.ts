import { BadRequestException, Injectable } from '@nestjs/common';
import { LoyaltyService, type LoyaltyDraft } from './loyalty.service';
import { buildLoyaltyComposerSystemPrompt } from 'src/agent/prompts/loyalty.prompt';

const COMPOSER_MODEL = 'moonshotai/kimi-k2';
const COMPOSER_TIMEOUT_MS = 30_000;

interface ComposerInput {
  prompt: string;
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
  earn_rate_points_per_dollar: number;
  redemption_rate_cents_per_point: number;
  min_redemption_points: number;
}

interface LLMError {
  error: string;
  suggestions?: string[];
}

const FALLBACK_SUGGESTIONS = [
  'Set up a simple rewards program',
  '1 point per dollar, 100 points for $5 off',
];

@Injectable()
export class LoyaltyComposerService {
  constructor(private readonly loyalty: LoyaltyService) {}

  async compose(organizationId: string, input: ComposerInput): Promise<ComposerResult> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new BadRequestException('OPENROUTER_API_KEY is not configured');

    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');

    const current = await this.loyalty.getProgram(organizationId);
    const systemPrompt = buildLoyaltyComposerSystemPrompt({
      current: {
        name: current.name,
        isActive: current.isActive,
        earnRatePointsPerDollar: current.earnRatePointsPerDollar,
        redemptionRateCentsPerPoint: current.redemptionRateCentsPerPoint,
        minRedemptionPoints: current.minRedemptionPoints,
      },
    });

    const llmResponse = await this.callLLM(apiKey, systemPrompt, prompt);
    const parsed = this.parseLLMResponse(llmResponse);

    if ('error' in parsed) {
      return { ok: false, error: parsed.error, suggestions: parsed.suggestions ?? FALLBACK_SUGGESTIONS };
    }

    const validation = this.validate(parsed);
    if (validation) {
      return { ok: false, error: validation, suggestions: FALLBACK_SUGGESTIONS };
    }

    const draft = await this.loyalty.createDraft(organizationId, {
      name: parsed.name.slice(0, 60),
      isActive: parsed.is_active,
      earnRatePointsPerDollar: parsed.earn_rate_points_per_dollar,
      redemptionRateCentsPerPoint: parsed.redemption_rate_cents_per_point,
      minRedemptionPoints: parsed.min_redemption_points,
    });

    return { ok: true, draft };
  }

  /** Single-shot OpenRouter call. No streaming, no tools. */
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
        max_tokens: 512,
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
        suggestions: Array.isArray(obj.suggestions)
          ? (obj.suggestions.filter((s) => typeof s === 'string') as string[])
          : [],
      };
    }

    if (
      typeof obj.name !== 'string' ||
      typeof obj.is_active !== 'boolean' ||
      typeof obj.earn_rate_points_per_dollar !== 'number' ||
      typeof obj.redemption_rate_cents_per_point !== 'number' ||
      typeof obj.min_redemption_points !== 'number'
    ) {
      return { error: this.fallbackError() };
    }

    return obj as unknown as LLMSuccess;
  }

  /** Server-side guardrails — defense against an LLM producing out-of-range values. */
  private validate(v: LLMSuccess): string | null {
    if (!v.name.trim()) return 'Program name cannot be empty.';
    if (!Number.isInteger(v.earn_rate_points_per_dollar) || v.earn_rate_points_per_dollar < 0 || v.earn_rate_points_per_dollar > 100) {
      return 'Earn rate must be 0–100 points per dollar.';
    }
    if (!Number.isInteger(v.redemption_rate_cents_per_point) || v.redemption_rate_cents_per_point < 1 || v.redemption_rate_cents_per_point > 100) {
      return 'Redemption value must be 1–100 cents per point.';
    }
    if (!Number.isInteger(v.min_redemption_points) || v.min_redemption_points < 1 || v.min_redemption_points > 100000) {
      return 'Minimum redemption must be between 1 and 100,000 points.';
    }
    return null;
  }

  private fallbackError(): string {
    return "I couldn't turn that into a rewards program. Could you say it a different way?";
  }
}
