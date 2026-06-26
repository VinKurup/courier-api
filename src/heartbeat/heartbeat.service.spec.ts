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
  const svc = new HeartbeatService(
    prisma as any,
    triggers as any,
    editorial as any,
    undefined as any,
    undefined as any,
  );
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

describe('HeartbeatService.approve', () => {
  function makeApproveDeps() {
    const prisma = {
      heartbeatCycle: {
        findUnique: vi.fn().mockResolvedValue({ id: 'hb_1', organizationId: 'org_1', status: 'PROPOSED', subject: 'Hi', bodyText: 'Come in.', triggerKind: 'new_item' }),
        update: vi.fn().mockResolvedValue({}),
      },
      customer: { findMany: vi.fn().mockResolvedValue([{ id: 'cus_1', email: 'a@x.com' }, { id: 'cus_2', email: 'b@x.com' }]) },
      newsletter: { create: vi.fn().mockResolvedValue({ id: 'nl_1' }) },
      newsletterRecipient: { createMany: vi.fn().mockResolvedValue({ count: 2 }), findMany: vi.fn().mockResolvedValue([{ id: 'nr_1' }, { id: 'nr_2' }]) },
      storefront: { findUnique: vi.fn().mockResolvedValue({ subdomain: 'pho99', customDomain: null }) },
    };
    const triggers = { detect: vi.fn() };
    const editorial = { propose: vi.fn() };
    const attribution = { createCampaign: vi.fn().mockResolvedValue([]) };
    const queue = { addBulk: vi.fn() };
    const svc = new HeartbeatService(prisma as any, triggers as any, editorial as any, attribution as any, queue as any);
    return { svc, prisma, attribution, queue };
  }

  it('creates a campaign-tagged newsletter, seeds attribution, fans out, marks SENT', async () => {
    const { svc, prisma, attribution, queue } = makeApproveDeps();
    const res = await svc.approve('hb_1');
    expect(prisma.newsletter.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ organizationId: 'org_1', campaignKey: 'heartbeat:hb_1', subject: 'Hi' }),
    }));
    expect(attribution.createCampaign).toHaveBeenCalledWith('org_1', 'heartbeat:hb_1', expect.any(String), [{ customerId: 'cus_1' }, { customerId: 'cus_2' }]);
    expect(queue.addBulk).toHaveBeenCalled();
    expect(prisma.heartbeatCycle.update).toHaveBeenCalledWith({ where: { id: 'hb_1' }, data: { status: 'SENT', newsletterId: 'nl_1' } });
    expect(res).toEqual({ ok: true, newsletterId: 'nl_1', recipientCount: 2 });
  });

  it('throws when the cycle is not PROPOSED', async () => {
    const { svc, prisma } = makeApproveDeps();
    prisma.heartbeatCycle.findUnique.mockResolvedValue({ id: 'hb_1', organizationId: 'org_1', status: 'SENT' });
    await expect(svc.approve('hb_1')).rejects.toThrow();
  });
});
