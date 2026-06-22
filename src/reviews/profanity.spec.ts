import { containsProfanity } from './profanity';

describe('containsProfanity', () => {
  it('passes clean text', () => {
    expect(containsProfanity('Great food, fast delivery, will order again')).toBe(false);
    expect(containsProfanity('')).toBe(false);
  });

  it('flags a banned word regardless of case', () => {
    expect(containsProfanity('this is SHIT')).toBe(true);
    expect(containsProfanity('what the fuck')).toBe(true);
  });

  it('matches whole words only — no Scunthorpe false positives', () => {
    expect(containsProfanity('the staff was a great assist')).toBe(false);
    expect(containsProfanity('class act, passed expectations')).toBe(false);
  });

  it('flags banned word with surrounding punctuation', () => {
    expect(containsProfanity('food was shit.')).toBe(true);
    expect(containsProfanity('(fuck!)')).toBe(true);
  });
});
