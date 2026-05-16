import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { RestaurantsService } from 'src/restaurants/restaurants.service';
import { buildOperatingExceptionComposerSystemPrompt } from 'src/agent/prompts/operating-exception.prompt';

const COMPOSER_MODEL = 'moonshotai/kimi-k2';
const COMPOSER_TIMEOUT_MS = 30_000;
const DRAFT_TTL_MS = 10 * 60 * 1000;
const DRAFT_KEY_PREFIX = 'exception-draft:';
const TIME_24H = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_YMD = /^\d{4}-\d{2}-\d{2}$/;

interface ComposerInput {
  restaurantId: string;
  prompt: string;
  priorDraftId?: string;
}

export interface ExceptionDraft {
  draftId: string;
  organizationId: string;
  restaurantId: string;
  date: string;
  isClosed: boolean;
  openTime: string | null;
  closeTime: string | null;
  reason: string | null;
  summary: string;
}

interface ComposerSuccess {
  ok: true;
  draft: ExceptionDraft;
}

interface ComposerError {
  ok: false;
  error: string;
  suggestions: string[];
}

export type ComposerResult = ComposerSuccess | ComposerError;

interface LLMSuccess {
  date: string;
  is_closed: boolean;
  open_time?: string | null;
  close_time?: string | null;
  reason?: string | null;
}

interface LLMError {
  error: string;
  suggestions?: string[];
}

@Injectable()
export class OperatingExceptionsComposerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly restaurantsService: RestaurantsService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async compose(organizationId: string, input: ComposerInput): Promise<ComposerResult> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new BadRequestException('OPENROUTER_API_KEY is not configured');
    }

    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');

    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: input.restaurantId, organizationId },
      select: { id: true, timezone: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const [weeklyHours, recentExceptions, priorDraft] = await Promise.all([
      this.prisma.operatingHour.findMany({
        where: { restaurantId: restaurant.id },
        orderBy: { dayOfWeek: 'asc' },
        select: { dayOfWeek: true, openTime: true, closeTime: true },
      }),
      this.prisma.operatingException.findMany({
        where: { restaurantId: restaurant.id },
        orderBy: { date: 'desc' },
        take: 20,
        select: {
          date: true,
          isClosed: true,
          openTime: true,
          closeTime: true,
          reason: true,
        },
      }),
      input.priorDraftId
        ? this.getDraft(input.priorDraftId, organizationId)
        : Promise.resolve(null),
    ]);

    const todayIso = this.todayInTz(restaurant.timezone);
    const systemPrompt = buildOperatingExceptionComposerSystemPrompt({
      todayIso,
      timezone: restaurant.timezone,
      weeklyHours: weeklyHours.map((h) => ({
        dayOfWeek: h.dayOfWeek,
        openTime: h.openTime,
        closeTime: h.closeTime,
      })),
      recentExceptions: recentExceptions.map((e) => ({
        date: e.date.toISOString().slice(0, 10),
        isClosed: e.isClosed,
        openTime: e.openTime,
        closeTime: e.closeTime,
        reason: e.reason,
      })),
      priorDraft: priorDraft
        ? {
            date: priorDraft.date,
            isClosed: priorDraft.isClosed,
            openTime: priorDraft.openTime,
            closeTime: priorDraft.closeTime,
            reason: priorDraft.reason,
          }
        : undefined,
    });

    const llmResponse = await this.callLLM(apiKey, systemPrompt, prompt);
    const parsed = this.parseLLMResponse(llmResponse);

    if ('error' in parsed) {
      return { ok: false, error: parsed.error, suggestions: parsed.suggestions ?? [] };
    }

    // Validate shape — guard against LLM drift.
    if (!DATE_YMD.test(parsed.date)) {
      return {
        ok: false,
        error: "I couldn't parse the date. Try a specific one like 'July 1' or 'Dec 25'.",
        suggestions: ['Closed Dec 25', "Canada Day, we're closed", 'Closing 5pm Friday'],
      };
    }
    if (!parsed.is_closed) {
      if (!parsed.open_time || !parsed.close_time) {
        return {
          ok: false,
          error: "I need both an open and close time for a partial-day exception.",
          suggestions: ['Open at noon Friday', 'Closing 5pm Friday for a private event'],
        };
      }
      if (!TIME_24H.test(parsed.open_time) || !TIME_24H.test(parsed.close_time)) {
        return {
          ok: false,
          error: 'Times must be in 24-hour HH:MM format.',
          suggestions: ['Closing at 17:00 Friday', 'Open at 11:00 Sunday'],
        };
      }
    }

    const draft = await this.createDraft(organizationId, restaurant.id, {
      date: parsed.date,
      isClosed: parsed.is_closed,
      openTime: parsed.is_closed ? null : parsed.open_time ?? null,
      closeTime: parsed.is_closed ? null : parsed.close_time ?? null,
      reason: parsed.reason ?? null,
    });

    return { ok: true, draft };
  }

  async getDraft(draftId: string, organizationId: string): Promise<ExceptionDraft | null> {
    const draft = await this.cache.get<ExceptionDraft>(DRAFT_KEY_PREFIX + draftId);
    if (!draft) return null;
    if (draft.organizationId !== organizationId) {
      throw new ForbiddenException('Draft does not belong to this organization');
    }
    return draft;
  }

  async confirmDraft(draftId: string, organizationId: string) {
    const draft = await this.getDraft(draftId, organizationId);
    if (!draft) throw new NotFoundException('Draft not found or expired');

    const result = await this.restaurantsService.createOperatingException(
      draft.restaurantId,
      organizationId,
      {
        date: draft.date,
        isClosed: draft.isClosed,
        openTime: draft.openTime ?? undefined,
        closeTime: draft.closeTime ?? undefined,
        reason: draft.reason ?? undefined,
      },
    );
    await this.cache.del(DRAFT_KEY_PREFIX + draftId);
    return result;
  }

  private async createDraft(
    organizationId: string,
    restaurantId: string,
    fields: {
      date: string;
      isClosed: boolean;
      openTime: string | null;
      closeTime: string | null;
      reason: string | null;
    },
  ): Promise<ExceptionDraft> {
    const draft: ExceptionDraft = {
      draftId: randomBytes(12).toString('hex'),
      organizationId,
      restaurantId,
      date: fields.date,
      isClosed: fields.isClosed,
      openTime: fields.openTime,
      closeTime: fields.closeTime,
      reason: fields.reason,
      summary: this.summarize(fields),
    };
    await this.cache.set(DRAFT_KEY_PREFIX + draft.draftId, draft, DRAFT_TTL_MS);
    return draft;
  }

  private summarize(fields: {
    date: string;
    isClosed: boolean;
    openTime: string | null;
    closeTime: string | null;
    reason: string | null;
  }): string {
    const parts: string[] = [fields.date];
    if (fields.isClosed) {
      parts.push('Closed all day');
    } else if (fields.openTime && fields.closeTime) {
      parts.push(`${fields.openTime}–${fields.closeTime}`);
    }
    if (fields.reason) parts.push(fields.reason);
    return parts.join(' • ');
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
        max_tokens: 512,
      }),
      signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`OpenRouter API error: ${response.status} - ${errorText}`);
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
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
      if (!match) return this.fallbackError();
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        return this.fallbackError();
      }
    }

    if (!parsed || typeof parsed !== 'object') return this.fallbackError();

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return {
        error: obj.error,
        suggestions: Array.isArray(obj.suggestions)
          ? (obj.suggestions.filter((s) => typeof s === 'string') as string[])
          : [],
      };
    }

    if (typeof obj.date !== 'string' || typeof obj.is_closed !== 'boolean') {
      return this.fallbackError();
    }

    return obj as unknown as LLMSuccess;
  }

  private fallbackError(): LLMError {
    return {
      error: "I couldn't turn that into an exception. Could you say it a different way?",
      suggestions: ['Closed Dec 25 for Christmas', "Canada Day, we're closed", 'Closing 5pm Friday for a private event'],
    };
  }

  /** "YYYY-MM-DD" for "today" in the supplied IANA timezone. */
  private todayInTz(timezone: string): string {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return fmt.format(new Date());
  }
}
