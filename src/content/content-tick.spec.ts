import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ContentRenderProcessor, CYCLE_TICK_JOB } from './content-render.processor';
import { ContentRenderService } from './content-render.service';
import { ContentEditorialService } from './content-editorial.service';
import { ResendClient } from '../notifications/resend.client';
import { PrismaService } from '../prisma/prisma.service';
import { CONTENT_QUEUE } from '../queues/queues.module';
import { Job } from 'bullmq';

function makePrismaMock() {
  return {
    contentPreferences: { findMany: vi.fn() },
    contentCycle: { findFirst: vi.fn(), count: vi.fn(), findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
    contentDecision: { updateMany: vi.fn() },
    restaurant: { findFirst: vi.fn().mockResolvedValue({ name: 'Saigon Taste' }) },
  };
}

describe('content cycle tick', () => {
  let processor: ContentRenderProcessor;
  let prisma: ReturnType<typeof makePrismaMock>;
  const editorial = { propose: vi.fn() };
  const renderService = { submitRender: vi.fn(), checkAndFinalize: vi.fn() };
  const resend = { send: vi.fn() };
  const queue = { add: vi.fn(), upsertJobScheduler: vi.fn() };

  beforeEach(async () => {
    process.env.CONTENT_ADMIN_EMAIL = 'vin@example.com';
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        ContentRenderProcessor,
        { provide: PrismaService, useValue: prisma },
        { provide: ContentRenderService, useValue: renderService },
        { provide: ContentEditorialService, useValue: editorial },
        { provide: ResendClient, useValue: resend },
        { provide: getQueueToken(CONTENT_QUEUE), useValue: queue },
      ],
    }).compile();
    processor = moduleRef.get(ContentRenderProcessor);
    vi.clearAllMocks();
  });

  it('proposes for enabled orgs that are due and notifies by email', async () => {
    prisma.contentPreferences.findMany.mockResolvedValue([{ organizationId: 'org_1', cadencePerWeek: 2 }]);
    prisma.contentCycle.findFirst.mockResolvedValue(null); // no open cycle
    prisma.contentCycle.count
      .mockResolvedValueOnce(0) // cycles this week < cadence
      .mockResolvedValueOnce(0); // asks this week (cap)
    editorial.propose.mockResolvedValue({ ok: true, cycleId: 'cyc_9' });

    await processor.process({ name: CYCLE_TICK_JOB, data: {} } as Job);

    expect(editorial.propose).toHaveBeenCalledWith('org_1', { capExceeded: false });
    expect(resend.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'vin@example.com' }));
  });

  it('skips orgs with an open cycle', async () => {
    prisma.contentPreferences.findMany.mockResolvedValue([{ organizationId: 'org_1', cadencePerWeek: 2 }]);
    prisma.contentCycle.findFirst.mockResolvedValue({ id: 'open' });
    await processor.process({ name: CYCLE_TICK_JOB, data: {} } as Job);
    expect(editorial.propose).not.toHaveBeenCalled();
  });

  it('skips orgs already at cadence and passes capExceeded when an ask happened this week', async () => {
    prisma.contentPreferences.findMany.mockResolvedValue([
      { organizationId: 'org_full', cadencePerWeek: 2 },
      { organizationId: 'org_capped', cadencePerWeek: 2 },
    ]);
    prisma.contentCycle.findFirst.mockResolvedValue(null);
    // org_full: 2 cycles already this week → skip. org_capped: 1 cycle, 1 ask → propose with capExceeded.
    prisma.contentCycle.count
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1);
    editorial.propose.mockResolvedValue({ ok: true, cycleId: 'cyc' });

    await processor.process({ name: CYCLE_TICK_JOB, data: {} } as Job);

    expect(editorial.propose).toHaveBeenCalledTimes(1);
    expect(editorial.propose).toHaveBeenCalledWith('org_capped', { capExceeded: true });
  });

  it('sweeps stale ASKED cycles to SKIPPED (keyed off uploadTokenExpiresAt)', async () => {
    prisma.contentPreferences.findMany.mockResolvedValue([]);
    prisma.contentCycle.findMany.mockResolvedValue([{ id: 'stale_1' }]);
    await processor.process({ name: CYCLE_TICK_JOB, data: {} } as Job);
    expect(prisma.contentCycle.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'ASKED',
          uploadTokenExpiresAt: { lt: expect.any(Date) },
        }),
      }),
    );
    expect(prisma.contentCycle.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ['stale_1'] } }), data: { status: 'SKIPPED' } }),
    );
  });

  it('does not propose when a RENDER_FAILED cycle is open', async () => {
    prisma.contentPreferences.findMany.mockResolvedValue([{ organizationId: 'org_failed', cadencePerWeek: 2 }]);
    prisma.contentCycle.findFirst.mockResolvedValue({ id: 'cyc_failed', status: 'RENDER_FAILED' });
    await processor.process({ name: CYCLE_TICK_JOB, data: {} } as Job);
    expect(editorial.propose).not.toHaveBeenCalled();
  });
});
