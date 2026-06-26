import { AttributionTokenService } from './attribution-token.service';

process.env.ATTRIBUTION_TOKEN_SECRET = 'test-secret-123';

const ref = { organizationId: 'org_1', campaignKey: 'camp_1', customerId: 'cus_1' };

describe('AttributionTokenService', () => {
  const svc = new AttributionTokenService();

  it('round-trips a signed token', () => {
    const token = svc.sign(ref, { expiresInSeconds: 60 });
    expect(svc.verify(token)).toEqual(ref);
  });

  it('rejects a tampered token', () => {
    const token = svc.sign(ref, { expiresInSeconds: 60 });
    expect(svc.verify(token + 'x')).toBeNull();
  });

  it('throws when a field contains the colon delimiter', () => {
    expect(() => svc.sign({ ...ref, campaignKey: 'heartbeat:hb_1' }, { expiresInSeconds: 60 })).toThrow();
  });

  it('rejects an expired token', () => {
    const token = svc.sign(ref, { expiresInSeconds: -10 });
    expect(svc.verify(token)).toBeNull();
  });

  it('rejects a malformed token', () => {
    expect(svc.verify('not-a-token')).toBeNull();
  });
});
