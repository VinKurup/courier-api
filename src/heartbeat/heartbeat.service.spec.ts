import { HeartbeatService } from './heartbeat.service';

function makeDeps() {
  const prisma = {
    heartbeatCycle: {
      findFirst: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn().mockResolvedValue({ id: 'hb_1' }),
    },
  };
  const triggers = { detect: vi.fn() };
  const editorial = { propose: vi.fn() };
  const svc = new HeartbeatService(prisma as any, triggers as any, editorial as any);
  return { svc, prisma, triggers, editorial };
}

describe('HeartbeatService.propose', () => {
  it('skips when a draft is already open', async () => {
    const { svc, prisma, triggers } = makeDeps();
    prisma.heartbeatCycle.findFirst.mockResolvedValue({ id: 'open' });
    const res = await svc.propose('org_1');
    expect(res).toEqual({ ok: false, reason: 'open-cycle' });
    expect(triggers.detect).not.toHaveBeenCalled();
  });

  it('skips when the weekly cap is hit', async () => {
    const { svc, prisma, triggers } = makeDeps();
    prisma.heartbeatCycle.count.mockResolvedValue(1);
    const res = await svc.propose('org_1');
    expect(res).toEqual({ ok: false, reason: 'weekly-cap' });
    expect(triggers.detect).not.toHaveBeenCalled();
  });

  it('skips when no trigger fires', async () => {
    const { svc, triggers } = makeDeps();
    triggers.detect.mockResolvedValue(null);
    const res = await svc.propose('org_1');
    expect(res).toEqual({ ok: false, reason: 'no-trigger' });
  });

  it('drafts and persists a PROPOSED cycle when a trigger fires', async () => {
    const { svc, prisma, triggers, editorial } = makeDeps();
    triggers.detect.mockResolvedValue({ kind: 'new_item', itemName: 'Pho', detail: 'New on the menu: Pho' });
    editorial.propose.mockResolvedValue({ subject: 'New pho', bodyText: 'Come try it.' });
    const res = await svc.propose('org_1');
    expect(res).toEqual({ ok: true, cycleId: 'hb_1' });
    expect(prisma.heartbeatCycle.create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org_1',
        triggerKind: 'new_item',
        triggerDetail: 'New on the menu: Pho',
        subject: 'New pho',
        bodyText: 'Come try it.',
      },
      select: { id: true },
    });
  });
});
