import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { buildReservationSettingsComposerSystemPrompt } from 'src/agent/prompts/reservation.prompt';

/**
 * Same model / budget knobs as CouponComposerService. Schema translation
 * doesn't need a frontier model.
 */
const COMPOSER_MODEL = 'moonshotai/kimi-k2';
const COMPOSER_TIMEOUT_MS = 30_000;

const ALLOWED_WINDOWS = new Set([15, 20, 30, 45, 60]);

interface ComposerInput {
  prompt: string;
}

export interface ComposerProposal {
  reservationWindowMinutes: number;
  defaultTurnTimeMinutes: number;
  buckets: Array<{
    label: string;
    minPartySize: number;
    maxPartySize: number;
    capacityPerWindow: number;
  }>;
}

interface ComposerSuccess {
  ok: true;
  proposal: ComposerProposal;
}

interface ComposerError {
  ok: false;
  error: string;
  suggestions: string[];
}

export type ComposerResult = ComposerSuccess | ComposerError;

interface LLMBucket {
  label?: string;
  min_party_size?: number;
  max_party_size?: number;
  capacity_per_window?: number;
}

interface LLMSuccess {
  reservation_window_minutes?: number;
  default_turn_time_minutes?: number;
  buckets?: LLMBucket[];
}

interface LLMError {
  error: string;
  suggestions?: string[];
}

const FALLBACK_SUGGESTIONS = [
  'Four small parties and two large per 30 minutes',
  'Three reservations every 15 minutes, any size up to 8',
];

@Injectable()
export class ReservationComposerService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Compose a settings proposal from a free-text description. Returns either
   * a structured proposal (ok=true) for the dashboard to apply to form state,
   * or an operator-facing error with rephrase suggestions (ok=false). Never
   * writes to the DB — the operator clicks Save in the modal to persist.
   */
  async compose(
    restaurantId: string,
    organizationId: string,
    input: ComposerInput,
  ): Promise<ComposerResult> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new BadRequestException('OPENROUTER_API_KEY is not configured');

    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');

    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId },
      select: {
        reservationWindowMinutes: true,
        defaultTurnTimeMinutes: true,
        reservationBuckets: {
          select: { label: true, minPartySize: true, maxPartySize: true, capacityPerWindow: true },
          orderBy: { minPartySize: 'asc' },
        },
      },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const systemPrompt = buildReservationSettingsComposerSystemPrompt({
      todayIso: new Date().toISOString().slice(0, 10),
      currentSettings: {
        reservationWindowMinutes: restaurant.reservationWindowMinutes,
        defaultTurnTimeMinutes: restaurant.defaultTurnTimeMinutes,
        buckets: restaurant.reservationBuckets.map((b) => ({
          label: b.label,
          minPartySize: b.minPartySize,
          maxPartySize: b.maxPartySize,
          capacityPerWindow: b.capacityPerWindow,
        })),
      },
    });

    const raw = await this.callLLM(apiKey, systemPrompt, prompt);
    const parsed = parseLLMResponse(raw);
    if ('error' in parsed) {
      return { ok: false, error: parsed.error, suggestions: parsed.suggestions ?? [] };
    }
    return validateAndShape(parsed);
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
}

function parseLLMResponse(raw: string): LLMSuccess | LLMError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) {
      return {
        error: "I couldn't turn that into reservation settings. Could you say it a different way?",
        suggestions: FALLBACK_SUGGESTIONS,
      };
    }
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return {
        error: "I couldn't turn that into reservation settings. Could you say it a different way?",
        suggestions: FALLBACK_SUGGESTIONS,
      };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return {
      error: "I couldn't turn that into reservation settings. Could you say it a different way?",
      suggestions: FALLBACK_SUGGESTIONS,
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.error === 'string') {
    return {
      error: obj.error,
      suggestions: Array.isArray(obj.suggestions)
        ? (obj.suggestions.filter((s) => typeof s === 'string') as string[])
        : [],
    };
  }
  return obj as unknown as LLMSuccess;
}

function validateAndShape(raw: LLMSuccess): ComposerResult {
  const window = Number(raw.reservation_window_minutes);
  if (!ALLOWED_WINDOWS.has(window)) {
    return {
      ok: false,
      error: `Window must be one of ${[...ALLOWED_WINDOWS].join(', ')} minutes.`,
      suggestions: FALLBACK_SUGGESTIONS,
    };
  }
  const turn = Number(raw.default_turn_time_minutes ?? 90);
  if (!Number.isInteger(turn) || turn < 15 || turn > 480) {
    return {
      ok: false,
      error: 'Default table-hold time must be between 15 and 480 minutes.',
      suggestions: FALLBACK_SUGGESTIONS,
    };
  }
  if (!Array.isArray(raw.buckets) || raw.buckets.length === 0) {
    return {
      ok: false,
      error: 'I need at least one party-size bucket. Tell me what sizes you can take.',
      suggestions: FALLBACK_SUGGESTIONS,
    };
  }

  const shaped: ComposerProposal['buckets'] = [];
  for (const b of raw.buckets) {
    const min = Number(b.min_party_size);
    const max = Number(b.max_party_size);
    const cap = Number(b.capacity_per_window);
    if (
      !Number.isInteger(min) ||
      !Number.isInteger(max) ||
      !Number.isInteger(cap) ||
      min < 1 ||
      max > 50 ||
      min > max ||
      cap < 1 ||
      cap > 1000
    ) {
      return {
        ok: false,
        error: 'One of the buckets has an invalid range or cap. Try rephrasing.',
        suggestions: FALLBACK_SUGGESTIONS,
      };
    }
    const label = typeof b.label === 'string' && b.label.trim() ? b.label.trim() : `Parties of ${min}-${max}`;
    shaped.push({ label, minPartySize: min, maxPartySize: max, capacityPerWindow: cap });
  }
  shaped.sort((a, b) => a.minPartySize - b.minPartySize);
  for (let i = 1; i < shaped.length; i++) {
    if (shaped[i].minPartySize <= shaped[i - 1].maxPartySize) {
      return {
        ok: false,
        error: `Buckets "${shaped[i - 1].label}" and "${shaped[i].label}" overlap on party size.`,
        suggestions: FALLBACK_SUGGESTIONS,
      };
    }
  }

  return {
    ok: true,
    proposal: {
      reservationWindowMinutes: window,
      defaultTurnTimeMinutes: turn,
      buckets: shaped,
    },
  };
}
