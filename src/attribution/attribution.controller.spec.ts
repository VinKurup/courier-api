import { AttributionController } from './attribution.controller';

function build() {
  const service = {
    recordTap: vi.fn().mockResolvedValue(true),
    campaignFunnels: vi.fn().mockResolvedValue([{ campaignKey: 'camp_1', sent: 3, tapped: 2, ordered: 1, revenueInCents: 2400, createdAt: new Date() }]),
  };
  const controller = new AttributionController(service as any);
  return { controller, service };
}

describe('AttributionController', () => {
  it('tap delegates to the service', async () => {
    const { controller, service } = build();
    const res = await controller.tap({ token: 'tok' });
    expect(service.recordTap).toHaveBeenCalledWith('tok');
    expect(res).toEqual({ ok: true });
  });

  it('campaigns returns the funnel for an org', async () => {
    const { controller, service } = build();
    const res = await controller.campaigns('org_1');
    expect(service.campaignFunnels).toHaveBeenCalledWith('org_1');
    expect(res).toHaveLength(1);
  });
});
