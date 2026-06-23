import { signOrderToken, verifyOrderToken } from './review-token';

const SECRET = 'test-secret';
const NOW_MS = 1_700_000_000_000; // a realistic ms epoch
const TTL_SECONDS = 100;           // → 100_000 ms window

describe('review order token (now = ms, ttl = seconds)', () => {
  it('round-trips a valid, unexpired token', () => {
    const token = signOrderToken('order_1', SECRET, { now: NOW_MS, ttlSeconds: TTL_SECONDS });
    // 50 seconds later, still inside the 100s window
    expect(verifyOrderToken(token, SECRET, { now: NOW_MS + 50_000 })).toBe('order_1');
  });

  it('rejects an expired token (past now + ttlSeconds*1000)', () => {
    const token = signOrderToken('order_1', SECRET, { now: NOW_MS, ttlSeconds: TTL_SECONDS });
    // 200 seconds later, past the 100s window
    expect(verifyOrderToken(token, SECRET, { now: NOW_MS + 200_000 })).toBeNull();
  });

  it('treats ttl as seconds: a 75-day token is still valid an hour later', () => {
    const SEVENTY_FIVE_DAYS = 75 * 24 * 60 * 60; // seconds
    const token = signOrderToken('order_1', SECRET, { now: NOW_MS, ttlSeconds: SEVENTY_FIVE_DAYS });
    expect(verifyOrderToken(token, SECRET, { now: NOW_MS + 60 * 60 * 1000 })).toBe('order_1'); // +1h
  });

  it('rejects a tampered token', () => {
    const token = signOrderToken('order_1', SECRET, { now: NOW_MS, ttlSeconds: TTL_SECONDS });
    const tampered = token.slice(0, -2) + (token.endsWith('a') ? 'bb' : 'aa');
    expect(verifyOrderToken(tampered, SECRET, { now: NOW_MS + 1000 })).toBeNull();
  });

  it('rejects a token signed with a different secret', () => {
    const token = signOrderToken('order_1', SECRET, { now: NOW_MS, ttlSeconds: TTL_SECONDS });
    expect(verifyOrderToken(token, 'other-secret', { now: NOW_MS + 1000 })).toBeNull();
  });
});
