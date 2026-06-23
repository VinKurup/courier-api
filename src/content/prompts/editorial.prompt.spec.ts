import { describe, expect, it } from 'vitest';
import { buildEditorialSystemPrompt } from './editorial.prompt';

const ARGS = {
  todayIso: '2026-06-15',
  restaurant: { name: 'Saigon Taste', city: 'Edmonton' },
  brandVoice: 'warm, family-run',
  menuItems: [{ name: 'Bún Bò Huế', categoryNames: ['Noodles'] }],
  activeCoupons: [{ code: 'PHO10', description: '10% off pho' }],
  preferences: { noStaffFaces: true, noAlcohol: false, noPrices: false, neverPost: 'no shots of the back alley', toneNotes: null },
  recentCycles: [{ templateId: 'dish_feature', angle: 'pho close-up', status: 'POSTED', createdAt: '2026-06-10' }],
  libraryClips: [{ id: 'clip_1', tags: ['pho', 'steam'], durationSeconds: 9, timesUsed: 1 }],
  localEvents: [{ name: 'Oilers home game', kind: 'sports', startsAt: '2026-06-17T19:00:00Z' }],
  operatingHours: [{ dayOfWeek: 'MONDAY', openTime: '07:00', closeTime: '14:00' }],
  capExceeded: false,
};

describe('buildEditorialSystemPrompt', () => {
  it('embeds rubric, library, events, and never-post rules', () => {
    const p = buildEditorialSystemPrompt(ARGS);
    expect(p).toContain('clip_1');
    expect(p).toContain('Oilers home game');
    expect(p).toContain('no shots of the back alley');
    expect(p).toContain('never show staff faces');
    expect(p).toContain('dish_feature'); // template catalog
    expect(p).toContain('Cadence beats topicality');
  });

  it('frames topical relevance generally — watchable events, not a hardcoded one', () => {
    const p = buildEditorialSystemPrompt(ARGS);
    // The rule must generalize (gather-worthy events) and must NOT name a specific event.
    expect(p).toContain('gather');
    expect(p).toContain('whether THIS restaurant');
    expect(p.toLowerCase()).not.toContain('world cup');
  });

  it('forbids shot requests when the weekly ask cap is hit', () => {
    const p = buildEditorialSystemPrompt({ ...ARGS, capExceeded: true });
    expect(p).toContain('must NOT request new footage');
  });

  it('embeds operating hours and the closed-for-the-event rule', () => {
    const p = buildEditorialSystemPrompt(ARGS);
    expect(p).toContain('MONDAY: 07:00–14:00');
    expect(p).toContain('Never anchor to an event the restaurant is closed for');
    const noHours = buildEditorialSystemPrompt({ ...ARGS, operatingHours: [] });
    expect(noHours).toContain('(unknown — assume standard dinner hours)');
  });

  it('always carries the platform third-party IP rule, even with no owner prefs set', () => {
    const p = buildEditorialSystemPrompt({
      ...ARGS,
      preferences: { noStaffFaces: false, noAlcohol: false, noPrices: false, neverPost: null, toneNotes: null },
    });
    expect(p).toContain('third-party logos');
    expect(p).toContain('broadcast/TV screens');
    expect(p).toContain('naming the event in text is fine');
  });
});
