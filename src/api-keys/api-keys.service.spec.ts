import { ApiKeysService } from './api-keys.service';

describe('ApiKeysService — POS keys', () => {
  const prisma = {
    apiKey: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), delete: vi.fn() },
    restaurant: { findFirst: vi.fn() },
  };
  const keys = new ApiKeysService(prisma as never);
  beforeEach(() => vi.resetAllMocks());

  it('keeps POS keys and admin keys apart', async () => {
    prisma.apiKey.findUnique.mockResolvedValue({ id: 'k1', restaurantId: 'r1' });
    await expect(keys.validate('sk_x')).rejects.toThrow('Invalid API key');
    await expect(keys.validatePosKey('sk_x')).resolves.toBe('r1');
    prisma.apiKey.findUnique.mockResolvedValue({ id: 'k2', restaurantId: null });
    await expect(keys.validate('sk_x')).resolves.toMatchObject({ id: 'k2' });
    await expect(keys.validatePosKey('sk_x')).rejects.toThrow('Invalid key');
  });

  it('never reads the hash back for a response', async () => {
    await keys.create('org_1', 'u1');
    await keys.findOne('k1', 'org_1');
    await keys.findAll('org_1');
    await keys.remove({ id: 'k1' });
    for (const query of Object.values(prisma.apiKey)) {
      expect(query.mock.calls[0][0].omit).toEqual({ hashedKey: true });
    }
  });

  it("won't create a key for another org's restaurant", async () => {
    prisma.restaurant.findFirst.mockResolvedValue(null);
    await expect(keys.createPosKey('org_1', 'u1', 'r2')).rejects.toThrow('Restaurant not found');
    expect(prisma.restaurant.findFirst.mock.calls[0][0].where).toEqual({ id: 'r2', organizationId: 'org_1' });
    expect(prisma.apiKey.create).not.toHaveBeenCalled();
  });
});
