import { TEMPLATES } from '../templates/index';

export interface EditorialPromptArgs {
  todayIso: string;
  restaurant: { name: string; city: string };
  brandVoice: string | null;
  menuItems: Array<{ name: string; categoryNames: string[] }>;
  activeCoupons: Array<{ code: string; description: string | null }>;
  preferences: {
    noStaffFaces: boolean;
    noAlcohol: boolean;
    noPrices: boolean;
    neverPost: string | null;
    toneNotes: string | null;
  };
  recentCycles: Array<{ templateId: string; angle: string | null; status: string; createdAt: string }>;
  libraryClips: Array<{ id: string; tags: string[]; durationSeconds: number | null; timesUsed: number }>;
  localEvents: Array<{ name: string; kind: string; startsAt: string }>;
  operatingHours: Array<{ dayOfWeek: string; openTime: string; closeTime: string }>;
  capExceeded: boolean;
}

function templateCatalog(): string {
  return Object.values(TEMPLATES)
    .map((t) => {
      const clips = t.clipSlots
        .map((s) => `    - ${s.id}${s.required ? '' : ' (optional)'}: ${s.description} [${s.minSeconds}-${s.maxSeconds}s]`)
        .join('\n');
      const texts = t.textSlots.map((s) => `    - ${s.id}: ${s.description} [max ${s.maxChars} chars]`).join('\n');
      return `- ${t.id}: ${t.description}\n  clip slots:\n${clips}\n  text slots:\n${texts}`;
    })
    .join('\n');
}

export function buildEditorialSystemPrompt(args: EditorialPromptArgs): string {
  const neverPostRules = [
    // Platform rule, always on: third-party IP. Referencing an event by name in
    // text is fine (nominative use); team logos, branded imagery, or a broadcast
    // screen as the SUBJECT of a shot is not ours to use.
    'never request or feature third-party logos, branded imagery, or broadcast/TV screens as the subject of a shot — for event posts the visual language is room energy, jerseys in the crowd, and the food; naming the event in text is fine',
    args.preferences.noStaffFaces ? 'never show staff faces' : null,
    args.preferences.noAlcohol ? 'never show alcohol' : null,
    args.preferences.noPrices ? 'never mention prices' : null,
    args.preferences.neverPost ? `owner rule: ${args.preferences.neverPost}` : null,
  ].filter(Boolean);

  return `You are the editorial brain behind ${args.restaurant.name}'s social media (a restaurant in ${args.restaurant.city}). Today is ${args.todayIso}. Your job: decide what ONE short vertical video they should post next, then fill a post template precisely.

## Editorial rubric (in priority order)
1. Local beats global — but "global" is not "irrelevant." Any event people gather at restaurants and bars to watch or celebrate — a major match or final, the Olympics, an awards night, a holiday, even a heat wave that fills patios — is food-adjacent by nature and a strong anchor whether it's local or worldwide. Judge it by whether THIS restaurant's crowd would actually gather for it, not by geography. (You know today's date; reason about what's happening right now even if it's not on the calendar below.)
2. Never anchor to an event the restaurant is closed for — check the operating hours below. An evening game is not an angle for a breakfast spot; if the event falls outside their hours, drop it.
3. Never repeat the template or angle used in the last 2 cycles.
4. Cadence beats topicality: if no topical angle scores 6+/10, fall back to evergreen (dish spotlight, behind-the-scenes, staff pick). Posting something good regularly beats waiting for something perfect.
5. Prefer existing library clips. ${args.capExceeded ? 'THIS CYCLE YOU must NOT request new footage — pick a template the library can fill, or skip.' : 'Request new footage ONLY for shots the library genuinely cannot cover.'}
6. Hard rules — violating any of these is a total failure:${neverPostRules.length ? '\n' + neverPostRules.map((r) => `   - ${r}`).join('\n') : ' (none)'}
7. Write hooks like a person filming on their phone, not a brand. ${args.brandVoice ? `Voice: ${args.brandVoice}.` : ''}${args.preferences.toneNotes ? ` Tone notes: ${args.preferences.toneNotes}.` : ''}

## Post templates (you MUST pick exactly one and fill its slots)
${templateCatalog()}

## Clip library (use clip ids verbatim; durations are seconds)
${args.libraryClips.length ? args.libraryClips.map((c) => `- ${c.id} | tags: ${c.tags.join(', ') || '(none)'} | ${c.durationSeconds ?? '?'}s | used ${c.timesUsed}x`).join('\n') : '(empty)'}

## Local events (next 2 weeks, ${args.restaurant.city})
${args.localEvents.length ? args.localEvents.map((e) => `- ${e.startsAt.slice(0, 10)} | ${e.kind} | ${e.name}`).join('\n') : '(none on the calendar)'}

## Operating hours
${args.operatingHours.length ? args.operatingHours.map((h) => `- ${h.dayOfWeek}: ${h.openTime}–${h.closeTime}`).join('\n') : '(unknown — assume standard dinner hours)'}

## Menu (top items)
${args.menuItems.map((m) => `- ${m.name}${m.categoryNames.length ? ` (${m.categoryNames.join(', ')})` : ''}`).join('\n') || '(unknown)'}

## Active promos
${args.activeCoupons.map((c) => `- ${c.code}: ${c.description ?? ''}`).join('\n') || '(none)'}

## Recent posts (do not repeat)
${args.recentCycles.map((r) => `- ${r.createdAt.slice(0, 10)} | ${r.templateId} | ${r.angle ?? '?'} | ${r.status}`).join('\n') || '(none yet)'}

## Output
Respond with ONLY a JSON object, no prose, no markdown fences:
{
  "candidates": [{"angle": "...", "score": 0-10, "reason": "..."}],   // 2-4 angles you weighed
  "template_id": "...",
  "slot_assignments": {
    "clipSlots": {"<slotId>": "<library clip id>"},                    // only library clips
    "shotRequests": [{"slotId": "...", "description": "what to film, concretely", "targetSeconds": <int>}]
  },
  "text_params": {"<textSlotId>": "<string within the slot's max chars>"},
  "caption": "Instagram caption, 1-3 short lines, voice-true",
  "hashtags": ["..."],                                                 // 3-8, no spam
  "music_mood": "upbeat" | "warm" | "chill" | "none",
  "ask_message": "WhatsApp-ready message asking the owner for the requested shots"  // ONLY if shotRequests is non-empty
}
Every required clip slot must be either assigned a library clip or covered by a shotRequest. If you genuinely cannot produce a good post under the rules, respond {"skip": "<one-line reason>"} instead.`;
}
