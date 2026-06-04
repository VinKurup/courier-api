import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { LoyaltyService } from './loyalty.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CACHE_MANAGER } from '@nestjs/cache-manager';

function makePrismaMock() {
  return {
    loyaltyProgram: { findUnique: vi.fn() },
    loyaltyReward: { findUnique: vi.fn() },
    customer: { findUnique: vi.fn() },
  };
}

function buildReward(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rw_1',
    pointCost: 200,
    isActive: true,
    program: { organizationId: 'org_1' },
    menuItem: { id: 'mi_1', name: 'Garlic Bread', status: 'ACTIVE' },
    ...overrides,
  };
}

async function build(prisma: ReturnType<typeof makePrismaMock>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      LoyaltyService,
      { provide: PrismaService, useValue: prisma },
      { provide: CACHE_MANAGER, useValue: { get: vi.fn(), set: vi.fn(), del: vi.fn() } },
    ],
  }).compile();
  return moduleRef.get(LoyaltyService);
}

describe('LoyaltyService.quoteRedemption', () => {
  let prisma: ReturnType<typeof makePrismaMock>;
  let service: LoyaltyService;

  beforeEach(async () => {
    prisma = makePrismaMock();
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'prog_1', isActive: true });
    prisma.loyaltyReward.findUnique.mockResolvedValue(buildReward());
    prisma.customer.findUnique.mockResolvedValue({ accountId: 'acct_1', loyaltyPoints: 500 });
    service = await build(prisma);
  });

  const params = { organizationId: 'org_1', customerId: 'c1', rewardId: 'rw_1', subtotalInCents: 1500 };

  it('returns the reward, menu item, and point cost on the happy path', async () => {
    const quote = await service.quoteRedemption(params);
    expect(quote).toMatchObject({ rewardId: 'rw_1', menuItemId: 'mi_1', menuItemName: 'Garlic Bread', pointCost: 200 });
  });

  it('rejects when the cart has no paid items', async () => {
    await expect(service.quoteRedemption({ ...params, subtotalInCents: 0 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the program is inactive', async () => {
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'prog_1', isActive: false });
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the reward lookup returns null', async () => {
    prisma.loyaltyReward.findUnique.mockResolvedValue(null);
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a reward from another org', async () => {
    prisma.loyaltyReward.findUnique.mockResolvedValue(buildReward({ program: { organizationId: 'org_OTHER' } }));
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the reward is deactivated', async () => {
    prisma.loyaltyReward.findUnique.mockResolvedValue(buildReward({ isActive: false }));
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the reward menu item is not ACTIVE', async () => {
    prisma.loyaltyReward.findUnique.mockResolvedValue(buildReward({ menuItem: { id: 'mi_1', name: 'X', status: 'ARCHIVED' } }));
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a guest (no accountId)', async () => {
    prisma.customer.findUnique.mockResolvedValue({ accountId: null, loyaltyPoints: 500 });
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the customer cannot afford the reward', async () => {
    prisma.customer.findUnique.mockResolvedValue({ accountId: 'acct_1', loyaltyPoints: 100 });
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });
});
