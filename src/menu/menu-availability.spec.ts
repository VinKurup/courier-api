import { isCategoryAvailableNow, validateAvailabilityWindow } from './menu-availability';

// All test dates use a fixed UTC instant; the helper converts to the
// restaurant's local time. Using America/Edmonton (MDT, UTC-6 during DST).
// 2026-07-15T05:30:00Z → 23:30 local in Edmonton.
const TZ = 'America/Edmonton';

describe('isCategoryAvailableNow', () => {
  const active = (from: string | null, to: string | null) => ({
    availableFrom: from,
    availableTo: to,
    isActive: true,
  });

  it('returns true when both bounds are null (always available)', () => {
    const at = new Date('2026-07-15T05:30:00Z'); // doesn't matter
    expect(isCategoryAvailableNow(active(null, null), TZ, at)).toBe(true);
  });

  it('returns false when isActive is false even if in window', () => {
    const at = new Date('2026-07-15T18:00:00Z'); // 12:00 local
    expect(isCategoryAvailableNow({ availableFrom: '06:00', availableTo: '23:00', isActive: false }, TZ, at)).toBe(
      false,
    );
  });

  it('returns true inside a non-wrapping daytime window', () => {
    const at = new Date('2026-07-15T18:00:00Z'); // 12:00 local
    expect(isCategoryAvailableNow(active('06:00', '23:00'), TZ, at)).toBe(true);
  });

  it('returns false before a non-wrapping window opens', () => {
    const at = new Date('2026-07-15T11:00:00Z'); // 05:00 local
    expect(isCategoryAvailableNow(active('06:00', '23:00'), TZ, at)).toBe(false);
  });

  it('returns false after a non-wrapping window closes', () => {
    const at = new Date('2026-07-16T06:30:00Z'); // 00:30 local
    expect(isCategoryAvailableNow(active('06:00', '23:00'), TZ, at)).toBe(false);
  });

  it('returns true inside a wraparound window (late-night, after midnight)', () => {
    // 2026-07-15T08:00:00Z → 02:00 local → inside 23:00–03:00
    const at = new Date('2026-07-15T08:00:00Z');
    expect(isCategoryAvailableNow(active('23:00', '03:00'), TZ, at)).toBe(true);
  });

  it('returns true inside a wraparound window (late-night, before midnight)', () => {
    // 2026-07-16T05:30:00Z → 23:30 local → inside 23:00–03:00
    const at = new Date('2026-07-16T05:30:00Z');
    expect(isCategoryAvailableNow(active('23:00', '03:00'), TZ, at)).toBe(true);
  });

  it('returns false outside a wraparound window (mid-afternoon)', () => {
    // 2026-07-15T20:00:00Z → 14:00 local → outside 23:00–03:00
    const at = new Date('2026-07-15T20:00:00Z');
    expect(isCategoryAvailableNow(active('23:00', '03:00'), TZ, at)).toBe(false);
  });

  it('is exclusive of the close time (HH:MM == availableTo → closed)', () => {
    // 23:00 exactly → start of late-night window, but already at end of daytime.
    const at = new Date('2026-07-16T05:00:00Z'); // 23:00 local
    expect(isCategoryAvailableNow(active('06:00', '23:00'), TZ, at)).toBe(false);
    expect(isCategoryAvailableNow(active('23:00', '03:00'), TZ, at)).toBe(true);
  });
});

describe('validateAvailabilityWindow', () => {
  it('accepts both null', () => {
    expect(validateAvailabilityWindow(null, null)).toEqual({ availableFrom: null, availableTo: null });
  });

  it('accepts undefined as null', () => {
    expect(validateAvailabilityWindow(undefined, undefined)).toEqual({ availableFrom: null, availableTo: null });
  });

  it('accepts a valid non-wrap window', () => {
    expect(validateAvailabilityWindow('06:00', '23:00')).toEqual({ availableFrom: '06:00', availableTo: '23:00' });
  });

  it('accepts a valid wraparound window', () => {
    expect(validateAvailabilityWindow('23:00', '03:00')).toEqual({ availableFrom: '23:00', availableTo: '03:00' });
  });

  it('rejects only one of the two set', () => {
    expect(() => validateAvailabilityWindow('06:00', null)).toThrow(/both be set or both null/);
    expect(() => validateAvailabilityWindow(null, '23:00')).toThrow(/both be set or both null/);
  });

  it('rejects malformed HH:MM', () => {
    expect(() => validateAvailabilityWindow('6:00', '23:00')).toThrow(/HH:MM/);
    expect(() => validateAvailabilityWindow('23:00', '24:00')).toThrow(/HH:MM/);
    expect(() => validateAvailabilityWindow('11pm', '3am')).toThrow(/HH:MM/);
  });

  it('rejects equal from/to (zero-length window)', () => {
    expect(() => validateAvailabilityWindow('23:00', '23:00')).toThrow(/zero-length/);
  });
});
