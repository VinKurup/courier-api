import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { ContentAdminController } from './content-admin.controller';
import { PrismaService } from '../prisma/prisma.service';
import { CONTENT_QUEUE } from '../queues/queues.module';
import { getQueueToken } from '@nestjs/bullmq';
import { ContentTokenService } from './content-token.service';
import { ContentEditorialService } from './content-editorial.service';

function makePrismaMock() {
  return {
    contentCycle: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    contentClip: { createManyAndReturn: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    localEvent: { create: vi.fn(), findMany: vi.fn(), delete: vi.fn() },
    cycleClipRequest: { count: vi.fn(), findMany: vi.fn() },
    contentDecision: { updateMany: vi.fn(), findFirst: vi.fn() },
    restaurant: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn() },
  };
}

describe('ContentAdminController', () => {
  let controller: ContentAdminController;
  let prisma: ReturnType<typeof makePrismaMock>;
  const queue = { add: vi.fn() };
  const editorial = { propose: vi.fn() };

  beforeEach(async () => {
    process.env.APP_CONTENT_SECRET = 'test-secret';
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentAdminController],
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: getQueueToken(CONTENT_QUEUE), useValue: queue },
        ContentTokenService,
        { provide: ContentEditorialService, useValue: editorial },
      ],
    }).compile();
    controller = moduleRef.get(ContentAdminController);
    vi.clearAllMocks();
  });

  it('creates clips + a SLOTS_FILLED cycle from raw URLs', async () => {
    prisma.contentClip.createManyAndReturn.mockResolvedValue([
      { id: 'clip_a' },
      { id: 'clip_b' },
    ]);
    prisma.contentCycle.create.mockResolvedValue({ id: 'cyc_1' });

    const res = await controller.createDevCycle('org_1', {
      templateId: 'dish_feature',
      clips: [
        { slotId: 'hero', url: 'https://cdn/a.mp4', durationSeconds: 5 },
        { slotId: 'detail', url: 'https://cdn/b.mp4', durationSeconds: 4 },
      ],
      textParams: { hook: 'hi', dish_name: 'Pho' },
      caption: 'caption text',
    });

    expect(res).toEqual({ id: 'cyc_1' });
    expect(prisma.contentCycle.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org_1',
          status: 'SLOTS_FILLED',
          templateId: 'dish_feature',
          slotAssignments: { clipSlots: { hero: 'clip_a', detail: 'clip_b' } },
        }),
      }),
    );
  });

  it('rejects an unknown template before touching the DB', async () => {
    await expect(
      controller.createDevCycle('org_1', { templateId: 'nope', clips: [], textParams: {} }),
    ).rejects.toThrow(/Unknown template/);
    expect(prisma.contentCycle.create).not.toHaveBeenCalled();
  });

  it('enqueues a render-submit job', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'SLOTS_FILLED' });
    await controller.submitRender('cyc_1');
    expect(queue.add).toHaveBeenCalledWith('render-submit', { cycleId: 'cyc_1' });
  });

  it('creates a local event with normalized lowercase region', async () => {
    prisma.localEvent.create.mockResolvedValue({ id: 'ev_1' });
    await controller.createLocalEvent({ region: 'Edmonton', name: 'Oilers home game', kind: 'sports', startsAt: '2026-06-20T19:00:00-06:00' });
    expect(prisma.localEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ region: 'edmonton', name: 'Oilers home game' }) }),
    );
  });

  it('lists upcoming events for a region plus global', async () => {
    prisma.localEvent.findMany.mockResolvedValue([]);
    await controller.listLocalEvents('Edmonton');
    expect(prisma.localEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ region: { in: ['edmonton', 'global'] }, startsAt: { gte: expect.any(Date) } }),
      }),
    );
  });

  it('lists cycles filtered by status', async () => {
    prisma.contentCycle.findMany = vi.fn().mockResolvedValue([]);
    prisma.restaurant.findMany = vi.fn().mockResolvedValue([]);
    await controller.listCycles('PROPOSED');
    expect(prisma.contentCycle.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'PROPOSED' } }),
    );
  });

  it('approve: library-covered cycle goes straight to SLOTS_FILLED and enqueues render', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'PROPOSED', organizationId: 'org_1' });
    prisma.cycleClipRequest.count = vi.fn().mockResolvedValue(0);
    prisma.contentCycle.updateMany.mockResolvedValue({ count: 1 });
    const res = await controller.approveCycle('cyc_1');
    expect(res.status).toBe('SLOTS_FILLED');
    expect(queue.add).toHaveBeenCalledWith('render-submit', { cycleId: 'cyc_1' });
  });

  it('approve: cycle with unfulfilled shot requests goes to ASKED with an upload token', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'PROPOSED', organizationId: 'org_1', askMessage: 'film pls' });
    prisma.cycleClipRequest.count = vi.fn().mockResolvedValue(2);
    prisma.contentCycle.updateMany.mockResolvedValue({ count: 1 });
    const res = await controller.approveCycle('cyc_1');
    expect(res.status).toBe('ASKED');
    expect(res.uploadToken).toBeTruthy();
    expect(res.uploadUrl).toContain('/upload/');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('approve: throws BadRequestException and does not enqueue when cycle already changed state', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'ASKED', organizationId: 'org_1' });
    prisma.cycleClipRequest.count = vi.fn().mockResolvedValue(0);
    prisma.contentCycle.updateMany.mockResolvedValue({ count: 0 });
    await expect(controller.approveCycle('cyc_1')).rejects.toThrow('Cycle was already approved or changed state');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('skip records the reason on the decision log', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'PROPOSED' });
    prisma.contentDecision.updateMany = vi.fn();
    await controller.skipCycle('cyc_1', { reason: 'wrong vibe' });
    expect(prisma.contentCycle.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'SKIPPED' } }),
    );
    expect(prisma.contentDecision.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { rejectionReason: 'wrong vibe' } }),
    );
  });

  it('detail returns cycle with clips, requests, and decision', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({
      id: 'cyc_1', organizationId: 'org_1', templateId: 'dish_feature',
      slotAssignments: { clipSlots: { hero: 'clip_a' } },
    });
    prisma.contentClip.findMany = vi.fn().mockResolvedValue([{ id: 'clip_a', url: 'https://x/a.mp4', tags: [] }]);
    prisma.cycleClipRequest.findMany = vi.fn().mockResolvedValue([]);
    prisma.contentDecision.findFirst = vi.fn().mockResolvedValue({ candidates: [] });
    prisma.restaurant = { findFirst: vi.fn().mockResolvedValue({ name: 'Joe' }) };
    const res = await controller.getCycleDetail('cyc_1');
    expect(res.restaurantName).toBe('Joe');
    expect(res.clips[0].id).toBe('clip_a');
  });

  it('updateText patches caption/textParams only on editable statuses', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'DELIVERED' });
    await controller.updateCycleText('cyc_1', { caption: 'new caption' });
    expect(prisma.contentCycle.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ caption: 'new caption' }) }),
    );
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'POSTED' });
    await expect(controller.updateCycleText('cyc_1', { caption: 'x' })).rejects.toThrow();
  });

  it('rerender flips DELIVERED back through the render pipe', async () => {
    prisma.contentCycle.updateMany.mockResolvedValue({ count: 1 });
    await controller.rerenderCycle('cyc_1');
    expect(queue.add).toHaveBeenCalledWith('render-submit', { cycleId: 'cyc_1' });
  });

  it('markPosted requires DELIVERED and records platform/url', async () => {
    prisma.contentCycle.updateMany.mockResolvedValue({ count: 1 });
    await controller.markPosted('cyc_1', { platform: 'instagram', url: 'https://ig/p/1' });
    expect(prisma.contentCycle.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cyc_1', status: 'DELIVERED' },
        data: { status: 'POSTED', postedPlatform: 'instagram', postedUrl: 'https://ig/p/1' },
      }),
    );
  });

  it('setViews and clip tag updates work', async () => {
    prisma.contentCycle.update.mockResolvedValue({});
    await controller.setViews('cyc_1', { viewsDay7: 1234 });
    expect(prisma.contentCycle.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { viewsDay7: 1234 } }),
    );
    prisma.contentClip.update = vi.fn();
    await controller.updateClipTags('clip_1', { tags: ['wok flame', 'dinner rush'] });
    expect(prisma.contentClip.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'clip_1' }, data: { tags: ['wok flame', 'dinner rush'] } }),
    );
  });

  it('regenerate skips the cycle and proposes a fresh one', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ id: 'cyc_1', status: 'PROPOSED', organizationId: 'org_1' });
    prisma.contentCycle.update.mockResolvedValue({});
    prisma.contentDecision.updateMany = vi.fn();
    prisma.contentCycle.count = vi.fn().mockResolvedValue(0);
    editorial.propose.mockResolvedValue({ ok: true, cycleId: 'cyc_2' });
    const res = await controller.regenerateCycle('cyc_1');
    expect(res).toEqual({ ok: true, cycleId: 'cyc_2' });
    expect(editorial.propose).toHaveBeenCalledWith('org_1', { capExceeded: false });
  });
});
