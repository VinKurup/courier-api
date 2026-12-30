import { describe, it, expect } from 'vitest';
import { toE164, phoneMatchVariants } from './phone.util.js';

describe('toE164', () => {
  it('normalizes a 10-digit North American number to E.164', () => {
    expect(toE164('5551234567')).toBe('+15551234567');
  });

  it('normalizes a formatted number with spaces and parens', () => {
    expect(toE164('(555) 123-4567')).toBe('+15551234567');
  });

  it('keeps an already-E.164 number', () => {
    expect(toE164('+15551234567')).toBe('+15551234567');
  });

  it('returns null for unparseable junk', () => {
    expect(toE164('not-a-phone')).toBeNull();
  });

  it('trims surrounding whitespace before parsing', () => {
    expect(toE164('  5551234567  ')).toBe('+15551234567');
  });
});

describe('phoneMatchVariants', () => {
  it('produces the common stored formats for an E.164 number', () => {
    const variants = phoneMatchVariants('+15551234567');
    expect(variants).toContain('+15551234567');
    expect(variants).toContain('5551234567');
    expect(variants).toContain('15551234567');
  });

  it('returns an empty array for empty input', () => {
    expect(phoneMatchVariants('')).toEqual([]);
  });
});
