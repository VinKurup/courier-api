import { buildSystemPrompt, buildUserPrompt, parseDraft } from './heartbeat.prompts';

describe('heartbeat prompts', () => {
  it('system prompt carries restaurant name and brand voice', () => {
    const p = buildSystemPrompt({ restaurantName: 'Pho 99', city: 'Edmonton', brandVoice: 'warm, a little cheeky' });
    expect(p).toContain('Pho 99');
    expect(p).toContain('warm, a little cheeky');
    expect(p.toLowerCase()).toContain('json');
  });

  it('user prompt describes a coupon trigger', () => {
    const p = buildUserPrompt({ kind: 'coupon_expiry', couponCode: 'SAVE10', detail: '10% off pho' });
    expect(p).toContain('10% off pho');
  });

  it('parseDraft reads clean JSON', () => {
    expect(parseDraft('{"subject":"Rainy day?","bodyText":"Come warm up."}')).toEqual({ subject: 'Rainy day?', bodyText: 'Come warm up.' });
  });

  it('parseDraft tolerates a ```json fence', () => {
    const raw = '```json\n{"subject":"Hi","bodyText":"There"}\n```';
    expect(parseDraft(raw)).toEqual({ subject: 'Hi', bodyText: 'There' });
  });

  it('parseDraft throws on missing fields', () => {
    expect(() => parseDraft('{"subject":"x"}')).toThrow();
  });
});
