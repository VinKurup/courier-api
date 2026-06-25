import { AttributionService } from './attribution.service';
import { AttributionTokenService } from './attribution-token.service';

process.env.ATTRIBUTION_TOKEN_SECRET = 'test-secret-123';

function makePrismaMock() {
  return {
    attributionEvent: {
      createMany: vi.fn().mockResolvedValue({ count: 2 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn(),
    },
  };
}

function build() {
  const prisma = makePrismaMock();
  const tokens = new AttributionTokenService();
  const svc = new AttributionService(prisma as any, tokens);
  return { svc, prisma, tokens };
}

describe('AttributionService', () => {
  it('createCampaign inserts one row per recipient and returns tracked links', async () => {
    const { svc, prisma } = build();
    const links = await svc.createCampaign('org_1', 'camp_1', 'shop.example.com', [
      { customerId: 'cus_1' },
      { customerId: 'cus_2' },
    ]);
    expect(prisma.attributionEvent.createMany).toHaveBeenCalledWith({
      data: [
        { organizationId: 'org_1', campaignKey: 'camp_1', customerId: 'cus_1' },
        { organizationId: 'org_1', campaignKey: 'camp_1', customerId: 'cus_2' },
      ],
      skipDuplicates: true,
    });
    expect(links).toHaveLength(2);
    expect(links[0].link).toContain('https://shop.example.com/?t=');
  });

  it('recordTap marks the matching un-tapped row', async () => {
    const { svc, prisma, tokens } = build();
    const token = tokens.sign({ organizationId: 'org_1', campaignKey: 'camp_1', customerId: 'cus_1' }, { expiresInSeconds: 60 });
    const ok = await svc.recordTap(token);
    expect(ok).toBe(true);
    expect(prisma.attributionEvent.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org_1', campaignKey: 'camp_1', customerId: 'cus_1', tappedAt: null },
      data: { tappedAt: expect.any(Date) },
    });
  });

  it('recordTap returns false for an invalid token without touching the db', async () => {
    const { svc, prisma } = build();
    const ok = await svc.recordTap('garbage');
    expect(ok).toBe(false);
    expect(prisma.attributionEvent.updateMany).not.toHaveBeenCalled();
  });

  it('recordConversion stamps order id and value on the matching row', async () => {
    const { svc, prisma, tokens } = build();
    const token = tokens.sign({ organizationId: 'org_1', campaignKey: 'camp_1', customerId: 'cus_1' }, { expiresInSeconds: 60 });
    const ok = await svc.recordConversion(token, 'ord_9', 2400);
    expect(ok).toBe(true);
    expect(prisma.attributionEvent.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org_1', campaignKey: 'camp_1', customerId: 'cus_1', orderId: null },
      data: { orderId: 'ord_9', convertedValueInCents: 2400 },
    });
  });

  it('campaignFunnels reduces rows into per-campaign funnels', async () => {
    const { svc, prisma } = build();
    prisma.attributionEvent.findMany.mockResolvedValue([
      { campaignKey: 'camp_1', tappedAt: new Date(), orderId: 'o1', convertedValueInCents: 2400, createdAt: new Date('2026-06-20') },
      { campaignKey: 'camp_1', tappedAt: new Date(), orderId: null, convertedValueInCents: null, createdAt: new Date('2026-06-20') },
      { campaignKey: 'camp_1', tappedAt: null, orderId: null, convertedValueInCents: null, createdAt: new Date('2026-06-20') },
    ]);
    const funnels = await svc.campaignFunnels('org_1');
    expect(funnels).toEqual([
      { campaignKey: 'camp_1', sent: 3, tapped: 2, ordered: 1, revenueInCents: 2400, createdAt: new Date('2026-06-20') },
    ]);
  });
});
