import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadsService } from './uploads.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';

const OWN_URL = 'https://proj.supabase.co/storage/v1/object/public/assets/menu-source/org_1/abc.jpg?v=1780436714755';
const THIRD_PARTY_URL = 'https://cdn.example.com/photo.jpg';

function makeStorageMock() {
  return {
    // Mirrors StorageService.isOwnObjectUrl: same origin + the public-object path.
    isOwnObjectUrl: vi.fn((u: string) => u.startsWith('https://proj.supabase.co/storage/v1/object/public/')),
    upload: vi
      .fn()
      .mockResolvedValue('https://proj.supabase.co/storage/v1/object/public/assets/storefront/org_1/new.jpg?v=2'),
  };
}

function makePrismaMock() {
  return {
    storefrontAsset: {
      findFirst: vi.fn(),
      create: vi.fn().mockResolvedValue({}),
    },
  };
}

describe('UploadsService.uploadFromUrl — no duplicate re-host of our own images', () => {
  let service: UploadsService;
  let storage: ReturnType<typeof makeStorageMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    storage = makeStorageMock();
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        UploadsService,
        { provide: StorageService, useValue: storage },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    service = moduleRef.get(UploadsService);

    // A valid image response, so the *old* (buggy) code path would happily
    // re-host and persist — making the "did not duplicate" assertions fail.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reuses an existing gallery asset instead of re-hosting + re-recording', async () => {
    prisma.storefrontAsset.findFirst.mockResolvedValue({
      payload: { url: OWN_URL, width: 800, height: 600, mimeType: 'image/jpeg' },
    });

    const result = await service.uploadFromUrl('org_1', OWN_URL);

    expect(result).toEqual({ url: OWN_URL, width: 800, height: 600, mimeType: 'image/jpeg' });
    // The whole point: no second copy in storage, no second library row.
    expect(storage.upload).not.toHaveBeenCalled();
    expect(prisma.storefrontAsset.create).not.toHaveBeenCalled();
  });

  it('still re-hosts genuine third-party URLs (no regression)', async () => {
    await service.uploadFromUrl('org_1', THIRD_PARTY_URL);

    expect(storage.upload).toHaveBeenCalledTimes(1);
    // skipAssetRow defaults to false → external images land in the library once.
    expect(prisma.storefrontAsset.create).toHaveBeenCalledTimes(1);
  });
});
