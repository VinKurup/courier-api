import { beforeEach, describe, expect, it } from 'vitest';
import { ContentTokenService } from './content-token.service';

describe('ContentTokenService', () => {
  let svc: ContentTokenService;

  beforeEach(() => {
    process.env.APP_CONTENT_SECRET = 'test-secret';
    svc = new ContentTokenService();
  });

  it('round-trips purpose + id', () => {
    const token = svc.sign('webhook', 'cycle_123');
    expect(svc.verify('webhook', token)).toBe('cycle_123');
  });

  it('rejects a token signed for a different purpose', () => {
    const token = svc.sign('webhook', 'cycle_123');
    expect(svc.verify('upload', token)).toBeNull();
  });

  it('rejects tampered tokens and garbage', () => {
    const token = svc.sign('webhook', 'cycle_123');
    expect(svc.verify('webhook', token.slice(0, -2) + 'aa')).toBeNull();
    expect(svc.verify('webhook', 'not.a.token')).toBeNull();
    expect(svc.verify('webhook', '')).toBeNull();
  });

  it('rejects expired tokens and accepts unexpired ones', () => {
    const token = svc.sign('upload', 'cycle_9', { expiresInSeconds: 60 });
    expect(svc.verify('upload', token)).toBe('cycle_9');
    const expired = svc.sign('upload', 'cycle_9', { expiresInSeconds: -1 });
    expect(svc.verify('upload', expired)).toBeNull();
  });
});
