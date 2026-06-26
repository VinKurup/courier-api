import { HeartbeatTriggerService } from './heartbeat-trigger.service';

function makePrisma() {
  return {
    coupon: { findFirst: vi.fn().mockResolvedValue(null) },
    menuItem: { findFirst: vi.fn().mockResolvedValue(null) },
  };
}

const NOW = new Date('2026-06-25T12:00:00Z');

describe('HeartbeatTriggerService', () => {
  it('returns a coupon_expiry trigger when a coupon expires soon', async () => {
    const prisma = makePrisma();
    prisma.coupon.findFirst.mockResolvedValue({ code: 'SAVE10', description: '10% off pho' });
    const svc = new HeartbeatTriggerService(prisma as any);
    const t = await svc.detect('org_1', NOW);
    expect(t).toEqual({ kind: 'coupon_expiry', couponCode: 'SAVE10', detail: '10% off pho' });
    expect(prisma.menuItem.findFirst).not.toHaveBeenCalled(); // coupon wins, short-circuits
  });

  it('returns a new_item trigger when no coupon but a recent item exists', async () => {
    const prisma = makePrisma();
    prisma.menuItem.findFirst.mockResolvedValue({ name: 'Bun Bo Hue' });
    const svc = new HeartbeatTriggerService(prisma as any);
    const t = await svc.detect('org_1', NOW);
    expect(t).toEqual({ kind: 'new_item', itemName: 'Bun Bo Hue', detail: 'New on the menu: Bun Bo Hue' });
  });

  it('returns null when nothing qualifies', async () => {
    const prisma = makePrisma();
    const svc = new HeartbeatTriggerService(prisma as any);
    expect(await svc.detect('org_1', NOW)).toBeNull();
  });
});
