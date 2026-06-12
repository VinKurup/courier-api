import { describe, expect, it } from 'vitest';
import { TEMPLATES, getTemplate } from './index';

describe('content templates', () => {
  it('registers all six templates', () => {
    for (const id of ['dish_feature', 'weekly_special', 'owner_intro', 'behind_the_scenes', 'game_night', 'holiday_hours']) {
      expect(getTemplate(id), id).toBeDefined();
    }
    expect(getTemplate('nope')).toBeUndefined();
  });

  it('every text slot fits inside the minimum possible timeline', () => {
    for (const t of Object.values(TEMPLATES)) {
      const minTotal = t.clipSlots
        .filter((s) => s.required)
        .reduce((sum, s) => sum + s.minSeconds, 0);
      for (const ts of t.textSlots) {
        expect(
          ts.startSeconds + ts.lengthSeconds,
          `${t.id}/${ts.id} overruns min timeline`,
        ).toBeLessThanOrEqual(minTotal);
      }
    }
  });

  it('every template renders between 8 and 30 seconds at the extremes', () => {
    for (const t of Object.values(TEMPLATES)) {
      const min = t.clipSlots.filter((s) => s.required).reduce((s, c) => s + c.minSeconds, 0);
      const max = t.clipSlots.reduce((s, c) => s + c.maxSeconds, 0);
      expect(min).toBeGreaterThanOrEqual(8);
      expect(max).toBeLessThanOrEqual(30);
    }
  });

  it('slot ids are unique within a template', () => {
    for (const t of Object.values(TEMPLATES)) {
      const ids = [...t.clipSlots.map((s) => s.id), ...t.textSlots.map((s) => s.id)];
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});
