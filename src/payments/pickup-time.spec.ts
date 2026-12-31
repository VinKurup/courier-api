import { describe, it, expect } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { validatePickupTime } from './pickup-time';

const NOW = new Date('2026-11-03T17:00:00Z');
const OPEN = { isOpen: true, closesAt: '2026-11-03T22:00:00Z' };
const plus = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString();

describe('validatePickupTime', () => {
  it('returns null for ASAP', () => {
    expect(validatePickupTime(undefined, NOW, OPEN)).toBeNull();
  });

  it('accepts a slot 30 min out', () => {
    expect(validatePickupTime(plus(30), NOW, OPEN)?.toISOString()).toBe(plus(30));
  });

  it('accepts exactly now + 20 and allows small clock skew', () => {
    expect(validatePickupTime(plus(20), NOW, OPEN)).not.toBeNull();
    expect(validatePickupTime(plus(16), NOW, OPEN)).not.toBeNull();
  });

  it('rejects a slot sooner than 20 min', () => {
    expect(() => validatePickupTime(plus(10), NOW, OPEN)).toThrow(BadRequestException);
  });

  it("uses the POS's shortest time to pickup when it has set one", () => {
    expect(() => validatePickupTime(plus(30), NOW, { ...OPEN, minPickupMinutes: 45 })).toThrow(/45 minutes/);
    expect(validatePickupTime(plus(5), NOW, { ...OPEN, minPickupMinutes: 0 })).not.toBeNull();
  });

  it('accepts closing time, rejects after close', () => {
    expect(validatePickupTime(OPEN.closesAt, NOW, OPEN)).not.toBeNull();
    expect(() => validatePickupTime(plus(5 * 60 + 1), NOW, OPEN)).toThrow(/before we close/);
  });

  it('rejects when the restaurant is closed', () => {
    expect(() => validatePickupTime(plus(30), NOW, { isOpen: false })).toThrow(/closed/);
  });

  it('rejects garbage', () => {
    expect(() => validatePickupTime('not-a-date', NOW, OPEN)).toThrow(/valid date/);
  });
});
