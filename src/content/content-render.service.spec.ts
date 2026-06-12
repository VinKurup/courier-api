import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { ContentRenderService } from './content-render.service';
import { ContentTokenService } from './content-token.service';
import { ShotstackClient } from './shotstack.client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';

function makePrismaMock() {
  return {
    contentCycle: { findUnique: vi.fn(), update: vi.fn() },
    contentClip: { findMany: vi.fn(), updateMany: vi.fn() },
    organization: { findUnique: vi.fn() },
  };
}

const CYCLE = {
  id: 'cyc_1',
  organizationId: 'org_1',
  status: 'SLOTS_FILLED',
  templateId: 'dish_feature',
  slotAssignments: { clipSlots: { hero: 'clip_a', detail: 'clip_b' } },
  textParams: { hook: 'Listen to that crunch', dish_name: 'Karaage' },
  musicTrack: null,
};

describe('ContentRenderService', () => {
  let svc: ContentRenderService;
  let prisma: ReturnType<typeof makePrismaMock>;
  const shotstack = { submitRender: vi.fn(), getRenderStatus: vi.fn() };
  const storage = { upload: vi.fn() };

  beforeEach(async () => {
    process.env.APP_CONTENT_SECRET = 'test-secret';
    process.env.APP_API_PUBLIC_URL = 'https://api.example';
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        ContentRenderService,
        ContentTokenService,
        { provide: ShotstackClient, useValue: shotstack },
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    svc = moduleRef.get(ContentRenderService);
    vi.clearAllMocks();
  });

  it('compiles, persists editSpec, submits, and flips to RENDERING', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.contentClip.findMany.mockResolvedValue([
      { id: 'clip_a', url: 'https://cdn/a.mp4', durationSeconds: 5 },
      { id: 'clip_b', url: 'https://cdn/b.mp4', durationSeconds: 4 },
    ]);
    prisma.organization.findUnique.mockResolvedValue({ brandProfile: { colors: { primary: '#C5A059' } }, assets: null });
    shotstack.submitRender.mockResolvedValue('rend_9');

    await svc.submitRender('cyc_1');

    const edit = shotstack.submitRender.mock.calls[0][0];
    expect(edit.callback).toContain('https://api.example/v1/content/webhooks/shotstack?token=');
    expect(prisma.contentCycle.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cyc_1' },
        data: expect.objectContaining({
          status: 'RENDERING',
          renderJobId: 'rend_9',
          editSpec: expect.anything(),
          renderSubmittedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('refuses to submit a cycle that is not SLOTS_FILLED', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE, status: 'PROPOSED' });
    await expect(svc.submitRender('cyc_1')).rejects.toThrow(/not in SLOTS_FILLED/);
    expect(shotstack.submitRender).not.toHaveBeenCalled();
  });

  it('finalize re-hosts the video and flips to DELIVERED', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE, status: 'RENDERING', renderJobId: 'rend_9' });
    shotstack.getRenderStatus.mockResolvedValue({ status: 'done', url: 'https://shotstack.cdn/out.mp4' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(Buffer.from('mp4bytes'), { status: 200 })),
    );
    storage.upload.mockResolvedValue('https://supabase/content-media/final/org_1/cyc_1.mp4?v=1');

    await svc.checkAndFinalize('cyc_1');

    expect(storage.upload).toHaveBeenCalledWith(
      'content-media',
      'final/org_1/cyc_1.mp4',
      expect.any(Buffer),
      'video/mp4',
    );
    expect(prisma.contentCycle.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'DELIVERED', finalVideoUrl: expect.stringContaining('cyc_1.mp4') }),
      }),
    );
    vi.unstubAllGlobals();
  });

  it('finalize marks RENDER_FAILED when Shotstack reports failed', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE, status: 'RENDERING', renderJobId: 'rend_9' });
    shotstack.getRenderStatus.mockResolvedValue({ status: 'failed' });

    await svc.checkAndFinalize('cyc_1');

    expect(prisma.contentCycle.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'RENDER_FAILED' }) }),
    );
  });

  it('finalize is a no-op while still rendering', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE, status: 'RENDERING', renderJobId: 'rend_9' });
    shotstack.getRenderStatus.mockResolvedValue({ status: 'rendering' });
    await svc.checkAndFinalize('cyc_1');
    expect(prisma.contentCycle.update).not.toHaveBeenCalled();
  });
});
