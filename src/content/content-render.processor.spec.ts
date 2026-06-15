import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ContentRenderProcessor } from './content-render.processor';
import { ContentRenderService } from './content-render.service';
import { ContentEditorialService } from './content-editorial.service';
import { ResendClient } from '../notifications/resend.client';
import { PrismaService } from '../prisma/prisma.service';
import { CONTENT_QUEUE } from '../queues/queues.module';

function makeJob(overrides: Partial<{ name: string; data: unknown; attemptsMade: number; opts: { attempts: number } }>) {
  return {
    name: 'render-submit',
    data: { cycleId: 'cyc_1' },
    attemptsMade: 0,
    opts: { attempts: 3 },
    ...overrides,
  };
}

describe('ContentRenderProcessor', () => {
  let processor: ContentRenderProcessor;
  let prisma: { contentCycle: { updateMany: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> } };
  let renderService: { submitRender: ReturnType<typeof vi.fn>; checkAndFinalize: ReturnType<typeof vi.fn> };
  let queue: {
    upsertJobScheduler: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    prisma = {
      contentCycle: {
        updateMany: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([]),
      },
    };
    renderService = {
      submitRender: vi.fn(),
      checkAndFinalize: vi.fn(),
    };
    queue = {
      upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        ContentRenderProcessor,
        { provide: PrismaService, useValue: prisma },
        { provide: ContentRenderService, useValue: renderService },
        { provide: ContentEditorialService, useValue: { propose: vi.fn() } },
        { provide: ResendClient, useValue: { send: vi.fn() } },
        { provide: getQueueToken(CONTENT_QUEUE), useValue: queue },
      ],
    }).compile();

    processor = moduleRef.get(ContentRenderProcessor);
    vi.clearAllMocks();
  });

  describe('render-submit job: final attempt (attemptsMade + 1 >= attempts)', () => {
    it('parks cycle as RENDER_FAILED and rethrows the error', async () => {
      const err = new Error('Shotstack timeout');
      renderService.submitRender.mockRejectedValue(err);

      const job = makeJob({ name: 'render-submit', data: { cycleId: 'cyc_1' }, attemptsMade: 2, opts: { attempts: 3 } });

      await expect(processor.process(job as never)).rejects.toThrow('Shotstack timeout');

      expect(prisma.contentCycle.updateMany).toHaveBeenCalledWith({
        where: { id: 'cyc_1', status: { in: ['SLOTS_FILLED', 'RENDERING'] } },
        data: { status: 'RENDER_FAILED' },
      });
    });
  });

  describe('render-submit job: non-final attempt (attemptsMade + 1 < attempts)', () => {
    it('rethrows the error but does NOT park the cycle', async () => {
      const err = new Error('transient network error');
      renderService.submitRender.mockRejectedValue(err);

      const job = makeJob({ name: 'render-submit', data: { cycleId: 'cyc_1' }, attemptsMade: 0, opts: { attempts: 3 } });

      await expect(processor.process(job as never)).rejects.toThrow('transient network error');

      expect(prisma.contentCycle.updateMany).not.toHaveBeenCalled();
    });
  });
});
