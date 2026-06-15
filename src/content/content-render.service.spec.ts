import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { ContentRenderService } from './content-render.service';
import { ContentTokenService } from './content-token.service';
import { ShotstackClient } from './shotstack.client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { resolveBrandForRender } from './brand-resolver';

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

// Real production shape: colors is an array of {name, hex}; logos is a map in assets
const REAL_ORG = {
  brandProfile: {
    colors: [
      { name: 'primary', hex: '#C5A059' },
      { name: 'background', hex: '#1C1C1C' },
    ],
    fonts: { headingFont: 'Montserrat', bodyFont: 'Inter' },
  },
  assets: {
    logos: {
      'square-dark': 'https://cdn/logos/square-dark.png',
      'default-dark': 'https://cdn/logos/default-dark.png',
    },
  },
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

  it('compiles, persists editSpec, submits, and flips to RENDERING (real org shapes)', async () => {
    prisma.contentCycle.findUnique.mockResolvedValue({ ...CYCLE });
    prisma.contentClip.findMany.mockResolvedValue([
      { id: 'clip_a', url: 'https://cdn/a.mp4', durationSeconds: 5 },
      { id: 'clip_b', url: 'https://cdn/b.mp4', durationSeconds: 4 },
    ]);
    prisma.organization.findUnique.mockResolvedValue(REAL_ORG);
    shotstack.submitRender.mockResolvedValue('rend_9');

    await svc.submitRender('cyc_1');

    const edit = shotstack.submitRender.mock.calls[0][0];

    // Webhook URL present
    expect(edit.callback).toContain('https://api.example/v1/content/webhooks/shotstack?token=');

    // Resolved primary color from colors array (name 'primary' → '#C5A059') appears in text overlay background
    // Track order: logo track [0], text track [1], video track [2]
    const textTrack = edit.timeline.tracks.find(
      (t: { clips: Array<{ asset: { type: string } }> }) =>
        t.clips.some((c) => c.asset.type === 'text'),
    );
    expect(textTrack).toBeDefined();
    const textClip = textTrack!.clips.find(
      (c: { asset: { type: string } }) => c.asset.type === 'text',
    );
    expect(textClip!.asset.background.color).toBe('#C5A059');

    // Logo clip present with resolved URL (no 'default' key → falls through to 'default-dark')
    const logoTrack = edit.timeline.tracks.find(
      (t: { clips: Array<{ asset: { type: string } }> }) =>
        t.clips.some((c) => c.asset.type === 'image'),
    );
    expect(logoTrack).toBeDefined();
    const logoClip = logoTrack!.clips.find(
      (c: { asset: { type: string } }) => c.asset.type === 'image',
    );
    expect(logoClip!.asset.src).toBe('https://cdn/logos/default-dark.png');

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

// ─── resolveBrandForRender unit tests ─────────────────────────────────────────

describe('resolveBrandForRender', () => {
  describe('primaryColor resolution', () => {
    it('picks a color named "primary" by case-insensitive match', () => {
      const colors = [
        { name: 'background', hex: '#111111' },
        { name: 'Primary', hex: '#C5A059' },
      ];
      const { primaryColor } = resolveBrandForRender(colors, null);
      expect(primaryColor).toBe('#C5A059');
    });

    it('falls back to first entry when no "primary" or "brand" name exists', () => {
      const colors = [
        { name: 'accent', hex: '#AABBCC' },
        { name: 'text', hex: '#222222' },
      ];
      const { primaryColor } = resolveBrandForRender(colors, null);
      expect(primaryColor).toBe('#AABBCC');
    });

    it('prefers "primary" over "brand" when both present', () => {
      const colors = [
        { name: 'brand-base', hex: '#000001' },
        { name: 'primary-cta', hex: '#FFAA00' },
      ];
      const { primaryColor } = resolveBrandForRender(colors, null);
      expect(primaryColor).toBe('#FFAA00');
    });

    it('falls back to "brand" name when no "primary" name exists', () => {
      const colors = [
        { name: 'accent', hex: '#123456' },
        { name: 'brand', hex: '#ABCDEF' },
      ];
      const { primaryColor } = resolveBrandForRender(colors, null);
      expect(primaryColor).toBe('#ABCDEF');
    });

    it('returns default when hex is invalid', () => {
      const colors = [{ name: 'primary', hex: 'not-a-color' }];
      const { primaryColor } = resolveBrandForRender(colors, null);
      expect(primaryColor).toBe('#1A1A1A');
    });

    it('accepts 3-char hex', () => {
      const colors = [{ name: 'primary', hex: '#F0A' }];
      const { primaryColor } = resolveBrandForRender(colors, null);
      expect(primaryColor).toBe('#F0A');
    });

    it('accepts 8-char hex (with alpha)', () => {
      const colors = [{ name: 'primary', hex: '#AABBCCDD' }];
      const { primaryColor } = resolveBrandForRender(colors, null);
      expect(primaryColor).toBe('#AABBCCDD');
    });

    it('returns default when colors array is empty', () => {
      const { primaryColor } = resolveBrandForRender([], null);
      expect(primaryColor).toBe('#1A1A1A');
    });

    it('returns default when colors is null', () => {
      const { primaryColor } = resolveBrandForRender(null, null);
      expect(primaryColor).toBe('#1A1A1A');
    });
  });

  describe('logoUrl resolution', () => {
    it('prefers logos["default"] first', () => {
      const assets = {
        logos: {
          default: 'https://cdn/default.png',
          'default-dark': 'https://cdn/default-dark.png',
        },
      };
      const { logoUrl } = resolveBrandForRender(null, assets);
      expect(logoUrl).toBe('https://cdn/default.png');
    });

    it('prefers logos["default-dark"] when no "default"', () => {
      const assets = {
        logos: {
          'square-dark': 'https://cdn/square-dark.png',
          'default-dark': 'https://cdn/default-dark.png',
        },
      };
      const { logoUrl } = resolveBrandForRender(null, assets);
      expect(logoUrl).toBe('https://cdn/default-dark.png');
    });

    it('prefers logos["default-light"] when no "default" or "default-dark"', () => {
      const assets = {
        logos: {
          'wide-light': 'https://cdn/wide-light.png',
          'default-light': 'https://cdn/default-light.png',
        },
      };
      const { logoUrl } = resolveBrandForRender(null, assets);
      expect(logoUrl).toBe('https://cdn/default-light.png');
    });

    it('falls back to first logos entry when no preferred key exists', () => {
      const assets = {
        logos: {
          'square-light': 'https://cdn/square-light.png',
          'wide-dark': 'https://cdn/wide-dark.png',
        },
      };
      const { logoUrl } = resolveBrandForRender(null, assets);
      // Object.values ordering — first value wins
      expect(logoUrl).toBe('https://cdn/square-light.png');
    });

    it('falls back to legacy assets.logoUrl when logos is absent', () => {
      const assets = { logoUrl: 'https://cdn/legacy-logo.png' };
      const { logoUrl } = resolveBrandForRender(null, assets);
      expect(logoUrl).toBe('https://cdn/legacy-logo.png');
    });

    it('prefers logos map over legacy logoUrl', () => {
      const assets = {
        logos: { 'default-dark': 'https://cdn/new.png' },
        logoUrl: 'https://cdn/legacy.png',
      };
      const { logoUrl } = resolveBrandForRender(null, assets);
      expect(logoUrl).toBe('https://cdn/new.png');
    });

    it('returns null when assets is null', () => {
      const { logoUrl } = resolveBrandForRender(null, null);
      expect(logoUrl).toBeNull();
    });

    it('returns null when logos map is empty and no legacy logoUrl', () => {
      const assets = { logos: {} };
      const { logoUrl } = resolveBrandForRender(null, assets);
      expect(logoUrl).toBeNull();
    });
  });

  describe('all-empty → defaults', () => {
    it('returns default color and null logo when everything is absent', () => {
      const result = resolveBrandForRender(undefined, undefined);
      expect(result).toEqual({ primaryColor: '#1A1A1A', logoUrl: null });
    });
  });
});
