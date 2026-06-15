import { ContentTemplate } from '../templates/types';
import { ShotstackClip, ShotstackEdit } from './shotstack-types';

export class CompileError extends Error {}

/** Returns an error string, or null if textParams exactly satisfy the template's text slots. */
export function validateTextParams(
  template: ContentTemplate,
  textParams: Record<string, string>,
): string | null {
  const known = new Set(template.textSlots.map((t) => t.id));
  for (const key of Object.keys(textParams)) {
    if (!known.has(key)) return `Unknown text param "${key}" for template "${template.id}"`;
  }
  for (const slot of template.textSlots) {
    const text = textParams[slot.id];
    if (text === undefined || text.trim() === '') return `Missing text param "${slot.id}" for template "${template.id}"`;
    if (text.length > slot.maxChars) return `Text param "${slot.id}" is ${text.length} chars; max is ${slot.maxChars}`;
  }
  return null;
}

export interface CompileInput {
  template: ContentTemplate;
  clips: Array<{ slotId: string; src: string; durationSeconds: number }>;
  textParams: Record<string, string>;
  brand: { primaryColor: string; logoUrl?: string | null };
  music?: { src: string } | null;
  webhookUrl?: string | null;
}

const OUT_WIDTH = 1080;
const OUT_HEIGHT = 1920;
const FONT_FAMILY = 'Montserrat ExtraBold';

/**
 * Deterministically compile a filled template into a Shotstack edit.
 * Throws CompileError on any invariant violation — invalid renders are
 * unrepresentable by construction; nothing reaches Shotstack unchecked.
 */
export function compileEdit(input: CompileInput): ShotstackEdit {
  const { template, brand } = input;

  // Build slot map — throw on duplicates so no footage is silently dropped.
  const bySlot = new Map<string, CompileInput['clips'][number]>();
  for (const c of input.clips) {
    if (bySlot.has(c.slotId)) throw new CompileError(`Duplicate clip for slot "${c.slotId}"`);
    bySlot.set(c.slotId, c);
  }

  // Reject clips whose slotId doesn't exist in this template.
  const knownClipSlotIds = new Set(template.clipSlots.map((s) => s.id));
  for (const c of input.clips) {
    if (!knownClipSlotIds.has(c.slotId)) {
      throw new CompileError(`Unknown clip slot "${c.slotId}" for template "${template.id}"`);
    }
  }

  // 1. Clip track: sequential, clamped to slot bounds, cover-cropped to 9:16.
  const videoClips: ShotstackClip[] = [];
  let cursor = 0;
  for (const slot of template.clipSlots) {
    const clip = bySlot.get(slot.id);
    if (!clip) {
      if (slot.required) {
        throw new CompileError(`Missing required clip slot "${slot.id}" in template "${template.id}"`);
      }
      continue;
    }
    if (!Number.isFinite(clip.durationSeconds) || clip.durationSeconds <= 0) {
      throw new CompileError(`Clip for slot "${slot.id}" has invalid duration ${clip.durationSeconds}`);
    }
    if (clip.durationSeconds < slot.minSeconds) {
      throw new CompileError(
        `Clip for slot "${slot.id}" is ${clip.durationSeconds}s; slot minimum is ${slot.minSeconds}s`,
      );
    }
    const length = Math.min(clip.durationSeconds, slot.maxSeconds);
    videoClips.push({
      asset: { type: 'video', src: clip.src, volume: slot.preserveAudio ? 1 : input.music ? 0 : 1 },
      start: cursor,
      length,
      fit: 'cover',
      position: 'center',
    });
    cursor += length;
  }
  const totalSeconds = cursor;

  if (videoClips.length === 0) {
    throw new CompileError(`Template "${template.id}" produced an empty timeline — at least one clip is required`);
  }

  // 2. Text overlays: agent supplies strings only; template owns placement.
  const textIssue = validateTextParams(template, input.textParams);
  if (textIssue) throw new CompileError(textIssue);
  const textClips: ShotstackClip[] = [];
  for (const slot of template.textSlots) {
    const text = input.textParams[slot.id];
    if (slot.startSeconds + slot.lengthSeconds > totalSeconds) {
      throw new CompileError(
        `Text slot "${slot.id}" runs from ${slot.startSeconds}s to ${slot.startSeconds + slot.lengthSeconds}s but timeline is only ${totalSeconds}s`,
      );
    }
    textClips.push({
      asset: {
        type: 'text',
        text,
        font: { family: FONT_FAMILY, size: slot.fontSizePx, color: '#FFFFFF' },
        alignment: { horizontal: 'center', vertical: 'center' },
        background: { color: brand.primaryColor, opacity: 0.85, padding: 24, borderRadius: 12 },
        width: 920,
        height: 120,
      },
      start: slot.startSeconds,
      length: slot.lengthSeconds,
      offset: { x: 0, y: yPercentToOffset(slot.yPercent) },
    });
  }

  // 3. Logo bug, bottom-right, full duration.
  const logoClips: ShotstackClip[] = brand.logoUrl
    ? [
        {
          asset: { type: 'image', src: brand.logoUrl },
          start: 0,
          length: totalSeconds,
          fit: 'contain',
          position: 'bottomRight',
          offset: { x: -0.04, y: 0.04 },
          opacity: 0.9,
        },
      ]
    : [];

  // Track order: Shotstack composites top track over lower ones —
  // logo over text over video; video track goes last.
  const tracks = [
    ...(logoClips.length ? [{ clips: logoClips }] : []),
    ...(textClips.length ? [{ clips: textClips }] : []),
    { clips: videoClips },
  ];

  return {
    timeline: {
      background: '#000000',
      ...(input.music ? { soundtrack: { src: input.music.src, effect: 'fadeInFadeOut' as const } } : {}),
      tracks,
    },
    output: { format: 'mp4', size: { width: OUT_WIDTH, height: OUT_HEIGHT } },
    ...(input.webhookUrl ? { callback: input.webhookUrl } : {}),
  };
}

/** Shotstack offset.y: 0 is center, +0.5 top edge, -0.5 bottom edge. */
function yPercentToOffset(yPercent: number): number {
  return Number((0.5 - yPercent / 100).toFixed(4));
}
