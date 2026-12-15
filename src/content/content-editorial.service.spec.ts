import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { ContentEditorialService, validateEditorialOutput } from './content-editorial.service';
import { PrismaService } from '../prisma/prisma.service';
import { getTemplate } from './templates/index';

const LIB = [
  { id: 'clip_hero', tags: ['pho'], durationSeconds: 9, timesUsed: 0 },
  { id: 'clip_detail', tags: ['steam'], durationSeconds: 5, timesUsed: 2 },
];

const GOOD = {
  candidates: [{ angle: 'pho steam', score: 7, reason: 'evergreen' }],
  template_id: 'dish_feature',
  slot_assignments: { clipSlots: { hero: 'clip_hero', detail: 'clip_detail' }, shotRequests: [] },
  text_params: { hook: 'You can hear this photo', dish_name: 'Bún Bò Huế' },
  caption: 'Steam first, questions later.',
  hashtags: ['#yeg', '#pho'],
  music_mood: 'warm',
};

describe('validateEditorialOutput', () => {
  it('accepts a fully library-covered output', () => {
    const r = validateEditorialOutput(GOOD, { library: LIB, capExceeded: false });
    expect(r).toEqual({ ok: true });
  });

  it('rejects unknown template, bad clip ids, short clips, over-length text', () => {
    expect(validateEditorialOutput({ ...GOOD, template_id: 'nope' }, { library: LIB, capExceeded: false }).ok).toBe(false);
    expect(
      validateEditorialOutput(
        { ...GOOD, slot_assignments: { clipSlots: { hero: 'ghost', detail: 'clip_detail' }, shotRequests: [] } },
        { library: LIB, capExceeded: false },
      ).ok,
    ).toBe(false);
    expect(
      validateEditorialOutput(
        { ...GOOD, slot_assignments: { clipSlots: { hero: 'clip_detail', detail: 'clip_hero' }, shotRequests: [] } },
        { library: LIB, capExceeded: false },
      ).ok, // clip_detail is 5s but hero needs ≥4 — fine; detail needs ≥4 and clip_hero is 9 — fine. Swap is VALID; use a real violation:
    ).toBe(true);
    expect(
      validateEditorialOutput(
        { ...GOOD, text_params: { hook: 'x'.repeat(43), dish_name: 'ok' } },
        { library: LIB, capExceeded: false },
      ).ok,
    ).toBe(false);
  });

  it('requires required slots to be covered by clip or shot request', () => {
    const out = { ...GOOD, slot_assignments: { clipSlots: { hero: 'clip_hero' }, shotRequests: [] } };
    expect(validateEditorialOutput(out, { library: LIB, capExceeded: false }).ok).toBe(false);
    const covered = {
      ...GOOD,
      slot_assignments: {
        clipSlots: { hero: 'clip_hero' },
        shotRequests: [{ slotId: 'detail', description: 'close-up of broth pour', targetSeconds: 5 }],
      },
      ask_message: 'Can you film a 5s close-up of the broth pour?',
    };
    expect(validateEditorialOutput(covered, { library: LIB, capExceeded: false }).ok).toBe(true);
  });

  it('rejects shot requests when cap exceeded, and missing ask_message when requests exist', () => {
    const withReq = {
      ...GOOD,
      slot_assignments: { clipSlots: { hero: 'clip_hero' }, shotRequests: [{ slotId: 'detail', description: 'broth', targetSeconds: 5 }] },
      ask_message: 'film pls',
    };
    expect(validateEditorialOutput(withReq, { library: LIB, capExceeded: true }).ok).toBe(false);
    expect(validateEditorialOutput({ ...withReq, ask_message: undefined }, { library: LIB, capExceeded: false }).ok).toBe(false);
  });

  it('rejects a clip shorter than its slot minimum', () => {
    const lib = [{ id: 'shorty', tags: [], durationSeconds: 2, timesUsed: 0 }, ...LIB];
    const out = { ...GOOD, slot_assignments: { clipSlots: { hero: 'shorty', detail: 'clip_detail' }, shotRequests: [] } };
    expect(validateEditorialOutput(out, { library: lib, capExceeded: false }).ok).toBe(false);
  });
});

function makePrismaMock() {
  return {
    restaurant: { findFirst: vi.fn() },
    organization: { findUnique: vi.fn() },
    menuItem: { findMany: vi.fn().mockResolvedValue([]) },
    coupon: { findMany: vi.fn().mockResolvedValue([]) },
    contentPreferences: { findUnique: vi.fn() },
    contentCycle: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn(), count: vi.fn().mockResolvedValue(0) },
    contentClip: { findMany: vi.fn() },
    localEvent: { findMany: vi.fn().mockResolvedValue([]) },
    operatingHour: { findMany: vi.fn().mockResolvedValue([]) },
    musicTrack: { findFirst: vi.fn().mockResolvedValue(null) },
    cycleClipRequest: { createMany: vi.fn() },
    contentDecision: { create: vi.fn() },
  };
}

describe('ContentEditorialService.propose', () => {
  let svc: ContentEditorialService;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [ContentEditorialService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    svc = moduleRef.get(ContentEditorialService);
    prisma.restaurant.findFirst.mockResolvedValue({ name: 'Saigon Taste', city: 'Edmonton' });
    prisma.organization.findUnique.mockResolvedValue({ brandProfile: null });
    prisma.contentPreferences.findUnique.mockResolvedValue({ noStaffFaces: false, noAlcohol: false, noPrices: false, neverPost: null, toneNotes: null });
    prisma.contentClip.findMany.mockResolvedValue(LIB);
  });

  it('creates a PROPOSED cycle + decision from a valid LLM output', async () => {
    vi.spyOn(svc as never as { callLLM: () => Promise<string> }, 'callLLM').mockResolvedValue(JSON.stringify(GOOD));
    prisma.contentCycle.create.mockResolvedValue({ id: 'cyc_new' });

    const result = await svc.propose('org_1', { capExceeded: false });

    expect(result).toEqual({ ok: true, cycleId: 'cyc_new' });
    expect(prisma.contentCycle.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org_1',
          status: 'PROPOSED',
          templateId: 'dish_feature',
          caption: 'Steam first, questions later.',
        }),
      }),
    );
    expect(prisma.contentDecision.create).toHaveBeenCalled();
  });

  it('records a decision (no cycle) when the LLM skips', async () => {
    vi.spyOn(svc as never as { callLLM: () => Promise<string> }, 'callLLM').mockResolvedValue(JSON.stringify({ skip: 'nothing scores' }));
    const result = await svc.propose('org_1', { capExceeded: false });
    expect(result.ok).toBe(false);
    expect(prisma.contentCycle.create).not.toHaveBeenCalled();
    expect(prisma.contentDecision.create).toHaveBeenCalled();
  });

  it('rejects invalid output without creating a cycle', async () => {
    vi.spyOn(svc as never as { callLLM: () => Promise<string> }, 'callLLM').mockResolvedValue(JSON.stringify({ ...GOOD, template_id: 'nope' }));
    const result = await svc.propose('org_1', { capExceeded: false });
    expect(result.ok).toBe(false);
    expect(prisma.contentCycle.create).not.toHaveBeenCalled();
    expect(prisma.contentDecision.create).toHaveBeenCalled();
  });

  it('retries once with the validation error and succeeds', async () => {
    // First call: GOOD but hook is 43 chars (maxChars is 42 for dish_feature) — fails validation
    const INVALID = { ...GOOD, text_params: { hook: 'x'.repeat(43), dish_name: 'Bún Bò Huế' } };
    const callLLMSpy = vi.spyOn(svc as never as { callLLM: () => Promise<string> }, 'callLLM')
      .mockResolvedValueOnce(JSON.stringify(INVALID))
      .mockResolvedValueOnce(JSON.stringify(GOOD));
    prisma.contentCycle.create.mockResolvedValue({ id: 'cyc_retry' });

    const result = await svc.propose('org_1', { capExceeded: false });

    expect(result).toEqual({ ok: true, cycleId: 'cyc_retry' });
    expect(callLLMSpy).toHaveBeenCalledTimes(2);
    // The second call's userPrompt (third positional arg) should mention the rejection
    const secondCallUserPrompt = (callLLMSpy.mock.calls[1] as unknown[])[2] as string;
    expect(secondCallUserPrompt).toContain('was rejected');
  });

  it('gives up after the retry also fails', async () => {
    // Both calls return invalid output (hook 43 chars > max 42)
    const INVALID = { ...GOOD, text_params: { hook: 'x'.repeat(43), dish_name: 'Bún Bò Huế' } };
    const callLLMSpy = vi.spyOn(svc as never as { callLLM: () => Promise<string> }, 'callLLM')
      .mockResolvedValue(JSON.stringify(INVALID));

    const result = await svc.propose('org_1', { capExceeded: false });

    expect(result.ok).toBe(false);
    expect(callLLMSpy).toHaveBeenCalledTimes(2);
    expect(prisma.contentCycle.create).not.toHaveBeenCalled();
    expect(prisma.contentDecision.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          rejectionReason: expect.stringContaining('after retry'),
        }),
      }),
    );
  });
});
