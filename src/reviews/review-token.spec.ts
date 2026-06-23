import { signOrderToken, verifyOrderToken } from './review-token';

const SECRET = 'test-secret';

describe('review order token', () => {
  it('round-trips a valid, unexpired token', () => {
    const token = signOrderToken('order_1', SECRET, { now: 1_000_000, ttlSeconds: 100 });
    expect(verifyOrderToken(token, SECRET, { now: 1_000_050 })).toBe('order_1');
  });

  it('rejects an expired token', () => {
    const token = signOrderToken('order_1', SECRET, { now: 1_000_000, ttlSeconds: 100 });
    expect(verifyOrderToken(token, SECRET, { now: 1_000_200 })).toBeNull();
  });

  it('rejects a tampered token', () => {
    const token = signOrderToken('order_1', SECRET, { now: 1_000_000, ttlSeconds: 100 });
    const tampered = token.slice(0, -2) + (token.endsWith('a') ? 'bb' : 'aa');
    expect(verifyOrderToken(tampered, SECRET, { now: 1_000_050 })).toBeNull();
  });

  it('rejects a token signed with a different secret', () => {
    const token = signOrderToken('order_1', SECRET, { now: 1_000_000, ttlSeconds: 100 });
    expect(verifyOrderToken(token, 'other-secret', { now: 1_000_050 })).toBeNull();
  });
});
