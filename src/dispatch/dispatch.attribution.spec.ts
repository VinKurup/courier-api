import { applyAttribution } from './dispatch.attribution';

describe('applyAttribution', () => {
  it('records conversion when a token is present', async () => {
    const attribution = { recordConversion: vi.fn().mockResolvedValue(true) };
    await applyAttribution(attribution as any, { id: 'ord_1', totalInCents: 2400 }, 'tok');
    expect(attribution.recordConversion).toHaveBeenCalledWith('tok', 'ord_1', 2400);
  });

  it('does nothing when no token', async () => {
    const attribution = { recordConversion: vi.fn() };
    await applyAttribution(attribution as any, { id: 'ord_1', totalInCents: 2400 }, undefined);
    expect(attribution.recordConversion).not.toHaveBeenCalled();
  });

  it('swallows attribution errors so checkout never fails', async () => {
    const attribution = { recordConversion: vi.fn().mockRejectedValue(new Error('boom')) };
    await expect(applyAttribution(attribution as any, { id: 'ord_1', totalInCents: 2400 }, 'tok')).resolves.toBeUndefined();
  });
});
