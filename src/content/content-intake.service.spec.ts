import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ContentIntakeService } from './content-intake.service';
import { ContentTokenService } from './content-token.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { CONTENT_QUEUE } from '../queues/queues.module';

function makePrismaMock() {
  return {
    contentCycle: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    cycleClipRequest: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    contentClip: { create: vi.fn() },
    restaurant: { findFirst: vi.fn().mockResolvedValue({ name: 'Saigon Taste' }) },
  };
}

const CYCLE = {
  id: 'cyc_1',
  organizationId: 'org_1',
  status: 'ASKED',
  templateId: 'game_night',
  askMessage: 'film pls',
  slotAssignments: { clipSlots: { food: 'clip_lib' } },
};
const REQUEST = { id: 'req_1', cycleId: 'cyc_1', slotId: 'energy', description: 'room energy', targetSeconds: 6, fulfilledByClipId: null };

describe('ContentIntakeService', () => {
  let svc: ContentIntakeService;
  let prisma: ReturnType<typeof makePrismaMock>;
  let tokens: ContentTokenService;
  const storage = { createSignedUploadUrl: vi.fn(), publicUrl: vi.fn() };
  const queue = { add: vi.fn() };
  let token: string;

  beforeEach(async () => {
    process.env.APP_CONTENT_SECRET = 'test-secret';
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        ContentIntakeService,
        ContentTokenService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
        { provide: getQueueToken(CONTENT_QUEUE), useValue: queue },
      ],
    }).compile();
    svc = moduleRef.get(ContentIntakeService);
    tokens = moduleRef.get(ContentTokenService);
    token = tokens.sign('upload', 'cyc_1', { expiresInSeconds: 3600 });
    vi.clearAllMocks();
  });

  it('getState resolves token → cycle, requests, restaurant name', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.cycleClipRequest.findMany.mockResolvedValue([REQUEST]);
    const state = await svc.getState(token);
    expect(state.restaurantName).toBe('Saigon Taste');
    expect(state.requests[0].slotId).toBe('energy');
    expect(state.status).toBe('ASKED');
  });

  it('rejects an invalid or wrong-purpose token', async () => {
    await expect(svc.getState('garbage')).rejects.toThrow();
    const webhookToken = tokens.sign('webhook', 'cyc_1');
    await expect(svc.getState(webhookToken)).rejects.toThrow();
  });

  it('createUploadIntent enforces mime and size, mints a signed URL', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.cycleClipRequest.findUnique.mockResolvedValue({ ...REQUEST });
    storage.createSignedUploadUrl.mockResolvedValue({ signedUrl: 'https://supa/put', path: 'clips/org_1/x.mp4' });

    const res = await svc.createUploadIntent(token, { requestId: 'req_1', mimeType: 'video/mp4', sizeBytes: 50_000_000 });
    expect(res.signedUrl).toBe('https://supa/put');

    await expect(
      svc.createUploadIntent(token, { requestId: 'req_1', mimeType: 'application/pdf', sizeBytes: 1000 }),
    ).rejects.toThrow(/MP4|MOV|WebM/i);
    await expect(
      svc.createUploadIntent(token, { requestId: 'req_1', mimeType: 'video/mp4', sizeBytes: 600 * 1024 * 1024 }),
    ).rejects.toThrow(/500/);
  });

  it('completeUpload rejects a clip shorter than the slot minimum', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.cycleClipRequest.findUnique.mockResolvedValue({ ...REQUEST });
    // game_night 'energy' slot minSeconds is 4
    await expect(
      svc.completeUpload(token, { requestId: 'req_1', path: 'clips/org_1/cyc_1/x.mp4', durationSeconds: 2, mimeType: 'video/mp4' }),
    ).rejects.toThrow(/at least 4/);
  });

  it('completeUpload rejects a path that does not start with the expected prefix', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.cycleClipRequest.findUnique.mockResolvedValue({ ...REQUEST });

    await expect(
      svc.completeUpload(token, { requestId: 'req_1', path: 'clips/other-org/whatever.mp4', durationSeconds: 8, mimeType: 'video/mp4' }),
    ).rejects.toThrow(/Invalid upload path/);
  });

  it('completeUpload rejects a request that is already fulfilled', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.cycleClipRequest.findUnique.mockResolvedValue({ ...REQUEST, fulfilledByClipId: 'clip_old' });

    await expect(
      svc.completeUpload(token, { requestId: 'req_1', path: 'clips/org_1/cyc_1/energy-abc.mp4', durationSeconds: 8, mimeType: 'video/mp4' }),
    ).rejects.toThrow(/already has a clip/);
  });

  it('completeUpload creates the clip, fulfills the request, patches slotAssignments', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.cycleClipRequest.findUnique.mockResolvedValue({ ...REQUEST });
    storage.publicUrl.mockReturnValue('https://supa/public/clips/org_1/cyc_1/energy-abc.mp4');
    prisma.contentClip.create.mockResolvedValue({ id: 'clip_new' });

    await svc.completeUpload(token, { requestId: 'req_1', path: 'clips/org_1/cyc_1/energy-abc.mp4', durationSeconds: 8, width: 1080, height: 1920, mimeType: 'video/mp4' });

    expect(prisma.contentClip.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org_1',
          requestedByCycleId: 'cyc_1',
          tags: ['room energy', 'owner-upload'],
        }),
      }),
    );
    expect(prisma.cycleClipRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'req_1' }, data: { fulfilledByClipId: 'clip_new' } }),
    );
    expect(prisma.contentCycle.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          slotAssignments: { clipSlots: { food: 'clip_lib', energy: 'clip_new' } },
        }),
      }),
    );
  });

  it('finish flips to SLOTS_FILLED and enqueues render when all required slots are covered', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({
      ...CYCLE,
      slotAssignments: { clipSlots: { food: 'clip_lib', energy: 'clip_new' } },
    });
    prisma.cycleClipRequest.findMany.mockResolvedValue([{ ...REQUEST, fulfilledByClipId: 'clip_new' }]);
    prisma.contentCycle.updateMany.mockResolvedValue({ count: 1 });

    const res = await svc.finish(token);
    expect(res).toEqual({ complete: true });
    expect(queue.add).toHaveBeenCalledWith('render-submit', { cycleId: 'cyc_1' });
  });

  it('finish reports missing required slots without flipping', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.cycleClipRequest.findMany.mockResolvedValue([REQUEST]);
    const res = await svc.finish(token);
    expect(res.complete).toBe(false);
    expect((res as { missing: string[] }).missing).toContain('energy');
    expect(queue.add).not.toHaveBeenCalled();
  });
});
