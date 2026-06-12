import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { ContentAdminController } from './content-admin.controller';
import { PrismaService } from '../prisma/prisma.service';
import { CONTENT_QUEUE } from '../queues/queues.module';
import { getQueueToken } from '@nestjs/bullmq';
import { ContentTokenService } from './content-token.service';

function makePrismaMock() {
  return {
    contentCycle: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
    contentClip: { createManyAndReturn: vi.fn() },
    localEvent: { create: vi.fn(), findMany: vi.fn(), delete: vi.fn() },
    cycleClipRequest: { count: vi.fn() },
    contentDecision: { updateMany: vi.fn() },
  };
}

describe('ContentAdminController', () => {
  let controller: ContentAdminController;
  let prisma: ReturnType<typeof makePrismaMock>;
  const queue = { add: vi.fn() };

  beforeEach(async () => {
    process.env.APP_CONTENT_SECRET = 'test-secret';
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentAdminController],
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: getQueueToken(CONTENT_QUEUE), useValue: queue },
        ContentTokenService,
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
});
