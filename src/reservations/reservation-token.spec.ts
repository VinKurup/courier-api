import { describe, it, expect } from 'vitest';
import { signReservationToken, verifyReservationToken } from './reservation-token';
import { signOrderToken } from 'src/reviews/review-token';

const SECRET = 'test-secret';
const NOW = Date.UTC(2026, 10, 3, 12);
const IN_TWO_DAYS = new Date(NOW + 2 * 24 * 3600_000);

describe('reservation token', () => {
  it('round-trips the reservation id', () => {
    const t = signReservationToken('res_1', IN_TWO_DAYS, SECRET, NOW);
    expect(verifyReservationToken(t, SECRET, NOW)).toBe('res_1');
  });

  it('expires a day after the booking', () => {
    const t = signReservationToken('res_1', IN_TWO_DAYS, SECRET, NOW);
    expect(verifyReservationToken(t, SECRET, IN_TWO_DAYS.getTime() + 23 * 3600_000)).toBe('res_1');
    expect(verifyReservationToken(t, SECRET, IN_TWO_DAYS.getTime() + 25 * 3600_000)).toBeNull();
  });

  it('rejects a wrong secret', () => {
    const t = signReservationToken('res_1', IN_TWO_DAYS, SECRET, NOW);
    expect(verifyReservationToken(t, 'other', NOW)).toBeNull();
  });

  it('rejects a review token signed with the same secret', () => {
    const review = signOrderToken('res_1', SECRET, { now: NOW, ttlSeconds: 3600 });
    expect(verifyReservationToken(review, SECRET, NOW)).toBeNull();
  });

  it('rejects a tampered token', () => {
    const t = signReservationToken('res_1', IN_TWO_DAYS, SECRET, NOW);
    expect(verifyReservationToken(t.slice(0, -2) + 'xx', SECRET, NOW)).toBeNull();
  });
});
