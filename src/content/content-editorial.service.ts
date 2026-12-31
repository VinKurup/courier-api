import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { CAPABLE_REQUEST, EDITORIAL_WEB_SEARCH_SUFFIX } from 'src/agent/composer-model';
import { PrismaService } from 'src/prisma/prisma.service';
import { validateTextParams } from './compiler/compiler';
import { buildEditorialSystemPrompt } from './prompts/editorial.prompt';
import { getTemplate } from './templates/index';

const EDITORIAL_TIMEOUT_MS = 90_000; // :online adds search latency
const MAX_CAPTION_CHARS = 2200; // Instagram hard limit
const RECENT_CYCLES = 6;

export interface ShotRequest {
  slotId: string;
  description: string;
  targetSeconds: number;
}

export interface EditorialOutput {
  candidates?: Array<{ angle: string; score: number; reason: string }>;
  template_id?: string;
  slot_assignments?: { clipSlots?: Record<string, string>; shotRequests?: ShotRequest[] };
  text_params?: Record<string, string>;
  caption?: string;
  hashtags?: string[];
  music_mood?: string;
  ask_message?: string;
  skip?: string;
}

export interface LibraryClipRow {
  id: string;
  tags: string[];
  durationSeconds: number | null;
  timesUsed: number;
}

export type EditorialValidation = { ok: true } | { ok: false; error: string };

/**
 * Hard validation of the editorial output. Pure function so it's testable and
 * so the prompt is never the defense: anything that passes here is render-safe
 * (modulo footage that hasn't arrived yet) and policy-safe.
 */
export function validateEditorialOutput(
  out: EditorialOutput,
  ctx: { library: LibraryClipRow[]; capExceeded: boolean },
): EditorialValidation {
  const reject = (error: string): EditorialValidation => ({ ok: false, error });

  const template = out.template_id ? getTemplate(out.template_id) : undefined;
  if (!template) return reject(`Unknown template "${out.template_id ?? '(missing)'}"`);

  const clipSlots = out.slot_assignments?.clipSlots ?? {};
  const shotRequests = out.slot_assignments?.shotRequests ?? [];
  const libById = new Map(ctx.library.map((c) => [c.id, c]));
  const slotById = new Map(template.clipSlots.map((s) => [s.id, s]));

  if (ctx.capExceeded && shotRequests.length > 0) {
    return reject('Weekly ask cap reached — shot requests are not allowed this cycle');
  }
  if (shotRequests.length > 0 && !out.ask_message?.trim()) {
    return reject('shotRequests present but ask_message missing');
  }

  for (const [slotId, clipId] of Object.entries(clipSlots)) {
    const slot = slotById.get(slotId);
    if (!slot) return reject(`Unknown clip slot "${slotId}" for template "${template.id}"`);
    const clip = libById.get(clipId);
    if (!clip) return reject(`Clip "${clipId}" is not in the library`);
    if (!clip.durationSeconds || clip.durationSeconds < slot.minSeconds) {
      return reject(`Clip "${clipId}" (${clip.durationSeconds ?? '?'}s) is shorter than slot "${slotId}" minimum ${slot.minSeconds}s`);
    }
  }
  for (const req of shotRequests) {
    if (!slotById.has(req.slotId)) return reject(`Shot request for unknown slot "${req.slotId}"`);
    if (clipSlots[req.slotId]) return reject(`Slot "${req.slotId}" both assigned and requested`);
    if (!req.description?.trim()) return reject(`Shot request for "${req.slotId}" has no description`);
  }
  for (const slot of template.clipSlots) {
    if (slot.required && !clipSlots[slot.id] && !shotRequests.some((r) => r.slotId === slot.id)) {
      return reject(`Required slot "${slot.id}" is neither assigned nor requested`);
    }
  }

  const textIssue = validateTextParams(template, out.text_params ?? {});
  if (textIssue) return reject(textIssue);

  if (!out.caption?.trim()) return reject('Missing caption');
  if (out.caption.length > MAX_CAPTION_CHARS) return reject('Caption exceeds Instagram limit');
  if (out.hashtags && (!Array.isArray(out.hashtags) || out.hashtags.length > 10)) {
    return reject('hashtags must be an array of at most 10');
  }
  return { ok: true };
}

export type ProposeResult = { ok: true; cycleId: string } | { ok: false; reason: string };

@Injectable()
export class ContentEditorialService {
  private readonly logger = new Logger(ContentEditorialService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Run one editorial cycle for an org: assemble context → LLM → validate → persist PROPOSED. */
  async propose(organizationId: string, opts: { capExceeded: boolean }): Promise<ProposeResult> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) return { ok: false, reason: 'OPENROUTER_API_KEY not configured' };

    const [restaurant, org, menuItems, coupons, prefs, recentCycles, library, operatingHours] = await Promise.all([
      this.prisma.restaurant.findFirst({
        where: { organizationId },
        select: { name: true, city: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.organization.findUnique({ where: { id: organizationId }, select: { brandProfile: true } }),
      this.prisma.menuItem.findMany({
        where: { organizationId, archivedAt: null },
        select: { name: true, categories: { select: { category: { select: { name: true } } } } },
        take: 60,
      }),
      this.prisma.coupon.findMany({
        where: { organizationId, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        select: { code: true, description: true },
        take: 10,
      }),
      this.prisma.contentPreferences.findUnique({ where: { organizationId } }),
      this.prisma.contentCycle.findMany({
        where: { organizationId },
        select: { templateId: true, angle: true, status: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: RECENT_CYCLES,
      }),
      this.prisma.contentClip.findMany({
        where: { organizationId },
        select: { id: true, tags: true, durationSeconds: true, timesUsed: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      // Hours: so the agent can't anchor to an event the restaurant is closed
      // for (evening game vs. a breakfast spot). Scoped via relation — pilot
      // orgs have one restaurant, same assumption as the rest of this bundle.
      this.prisma.operatingHour.findMany({
        where: { restaurant: { organizationId } },
        orderBy: { dayOfWeek: 'asc' },
        select: { dayOfWeek: true, openTime: true, closeTime: true },
      }),
    ]);
    if (!restaurant) return { ok: false, reason: 'No restaurant for org' };

    const region = restaurant.city.trim().toLowerCase();
    const localEvents = await this.prisma.localEvent.findMany({
      where: {
        region: { in: [region, 'global'] },
        startsAt: { gte: new Date(), lte: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) },
      },
      orderBy: { startsAt: 'asc' },
      take: 20,
    });

    const brandVoice = extractVoice(org?.brandProfile);
    const systemPrompt = buildEditorialSystemPrompt({
      todayIso: new Date().toISOString().slice(0, 10),
      restaurant: { name: restaurant.name, city: restaurant.city },
      brandVoice,
      menuItems: menuItems.map((m) => ({ name: m.name, categoryNames: m.categories.map((c) => c.category.name) })),
      activeCoupons: coupons,
      preferences: {
        noStaffFaces: prefs?.noStaffFaces ?? false,
        noAlcohol: prefs?.noAlcohol ?? false,
        noPrices: prefs?.noPrices ?? false,
        neverPost: prefs?.neverPost ?? null,
        toneNotes: prefs?.toneNotes ?? null,
      },
      recentCycles: recentCycles.map((c) => ({
        templateId: c.templateId,
        angle: c.angle,
        status: c.status,
        createdAt: c.createdAt.toISOString(),
      })),
      libraryClips: library,
      localEvents: localEvents.map((e) => ({ name: e.name, kind: e.kind, startsAt: e.startsAt.toISOString() })),
      operatingHours: operatingHours.map((h) => ({
        dayOfWeek: h.dayOfWeek as string,
        openTime: h.openTime,
        closeTime: h.closeTime,
      })),
      capExceeded: opts.capExceeded,
    });

    let parsed: EditorialOutput | null = null;
    let lastError: string | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const userPrompt =
        attempt === 0
          ? 'Decide the next post now.'
          : `Decide the next post now. Your previous attempt was rejected: ${lastError}. Fix exactly that problem and output the corrected JSON.`;
      const raw = await this.callLLM(apiKey, systemPrompt, userPrompt);
      parsed = this.parseLLMResponse(raw);
      if (!parsed) {
        lastError = 'Unparseable LLM output';
        continue;
      }
      if (parsed.skip) break;
      const valid = validateEditorialOutput(parsed, { library, capExceeded: opts.capExceeded });
      if (valid.ok) {
        lastError = null;
        break;
      }
      lastError = valid.error;
      this.logger.warn(`Editorial attempt ${attempt + 1} rejected for ${organizationId}: ${valid.error}`);
    }
    if (!parsed) {
      await this.recordDecision(organizationId, null, null, lastError ?? 'Unparseable LLM output');
      return { ok: false, reason: lastError ?? 'Unparseable LLM output' };
    }
    if (parsed.skip) {
      await this.recordDecision(organizationId, parsed, null, `Skipped: ${parsed.skip}`);
      return { ok: false, reason: `skip: ${parsed.skip}` };
    }
    if (lastError) {
      await this.recordDecision(organizationId, parsed, null, `Rejected after retry: ${lastError}`);
      return { ok: false, reason: lastError };
    }

    const mood = parsed.music_mood && parsed.music_mood !== 'none' ? parsed.music_mood : null;
    const music = mood
      ? await this.prisma.musicTrack.findFirst({ where: { active: true, moodTags: { has: mood } } })
      : null;

    const shotRequests = parsed.slot_assignments?.shotRequests ?? [];
    const cycle = await this.prisma.contentCycle.create({
      data: {
        organizationId,
        status: 'PROPOSED',
        templateId: parsed.template_id!,
        slotAssignments: { clipSlots: parsed.slot_assignments?.clipSlots ?? {} },
        textParams: parsed.text_params ?? {},
        angle: parsed.candidates?.length ? topAngle(parsed.candidates) : null,
        caption: parsed.caption!,
        hashtags: parsed.hashtags ?? [],
        askMessage: shotRequests.length ? parsed.ask_message : null,
        musicTrackId: music?.id ?? null,
      },
      select: { id: true },
    });
    if (shotRequests.length) {
      await this.prisma.cycleClipRequest.createMany({
        data: shotRequests.map((r) => ({
          cycleId: cycle.id,
          slotId: r.slotId,
          description: r.description,
          targetSeconds: Math.max(1, Math.round(r.targetSeconds || 5)),
        })),
      });
    }
    await this.recordDecision(organizationId, parsed, cycle.id, null);
    this.logger.log(`Cycle ${cycle.id} proposed for ${organizationId} (${parsed.template_id})`);
    return { ok: true, cycleId: cycle.id };
  }

  private async recordDecision(
    organizationId: string,
    parsed: EditorialOutput | null,
    cycleId: string | null,
    rejectionReason: string | null,
  ): Promise<void> {
    await this.prisma.contentDecision.create({
      data: {
        organizationId,
        cycleId,
        candidates: parsed?.candidates != null ? (parsed.candidates as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        chosenAngle: parsed?.candidates?.length ? topAngle(parsed.candidates) : (parsed?.skip ?? null),
        templateId: parsed?.template_id ?? null,
        rejectionReason,
      },
    });
  }

  private async callLLM(apiKey: string, systemPrompt: string, userPrompt: string): Promise<string> {
    const signal = AbortSignal.timeout(EDITORIAL_TIMEOUT_MS);
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...CAPABLE_REQUEST,
        models: CAPABLE_REQUEST.models.map((model) => `${model}${EDITORIAL_WEB_SEARCH_SUFFIX}`),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.4,
        max_tokens: 4096,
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

  /** JSON-with-prose-recovery, same discipline as the coupon composer. */
  private parseLLMResponse(raw: string): EditorialOutput | null {
    try {
      return JSON.parse(raw) as EditorialOutput;
    } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return null;
      try {
        return JSON.parse(match[0]) as EditorialOutput;
      } catch {
        return null;
      }
    }
  }
}

function topAngle(candidates: Array<{ angle: string; score: number }>): string {
  return [...candidates].sort((a, b) => b.score - a.score)[0]?.angle ?? '';
}

function extractVoice(brandProfile: unknown): string | null {
  const voice = (brandProfile as { voice?: unknown } | null)?.voice;
  return typeof voice === 'string' && voice.trim() ? voice.trim() : null;
}
