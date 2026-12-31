import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { LoyaltyService } from './loyalty.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorefrontCacheService } from '../storefronts/storefront-cache.service.js';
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
      { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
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

  const params = {
    organizationId: 'org_1',
    customerId: 'c1',
    accountId: 'acct_1',
    rewardId: 'rw_1',
    subtotalInCents: 1500,
  };

  it('returns the reward, menu item, and point cost on the happy path', async () => {
    const quote = await service.quoteRedemption(params);
    expect(quote).toMatchObject({ rewardId: 'rw_1', menuItemId: 'mi_1', menuItemName: 'Garlic Bread', pointCost: 200 });
  });

  it('rejects when the cart has no paid items', async () => {
    await expect(service.quoteRedemption({ ...params, subtotalInCents: 0 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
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
    prisma.loyaltyReward.findUnique.mockResolvedValue(
      buildReward({ menuItem: { id: 'mi_1', name: 'X', status: 'ARCHIVED' } }),
    );
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a guest (no accountId)', async () => {
    prisma.customer.findUnique.mockResolvedValue({ accountId: null, loyaltyPoints: 500 });
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([undefined, 'acct_other'])("rejects spending a member's points when the session is %s", async (accountId) => {
    await expect(service.quoteRedemption({ ...params, accountId })).rejects.toThrow('Sign in to redeem rewards.');
  });

  it('rejects when the customer cannot afford the reward', async () => {
    prisma.customer.findUnique.mockResolvedValue({ accountId: 'acct_1', loyaltyPoints: 100 });
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('LoyaltyService.applyRedemption', () => {
  function makeApplyPrisma() {
    return { $transaction: vi.fn(), customer: { update: vi.fn() }, loyaltyTransaction: { create: vi.fn() } };
  }
  async function buildApply(prisma: ReturnType<typeof makeApplyPrisma>) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        LoyaltyService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: { get: vi.fn(), set: vi.fn(), del: vi.fn() } },
        { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
      ],
    }).compile();
    return moduleRef.get(LoyaltyService);
  }
  const params = { customerId: 'c1', rewardId: 'rw_1', orderId: 'o1', pointCost: 200 };

  it('runs the debit transaction once', async () => {
    const prisma = makeApplyPrisma();
    prisma.$transaction.mockResolvedValue([]);
    const service = await buildApply(prisma);
    await service.applyRedemption(params);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });

  it('is a no-op when the REDEMPTION row already exists (P2002)', async () => {
    const prisma = makeApplyPrisma();
    const { Prisma } = await import('../generated/prisma/client.js');
    prisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    const service = await buildApply(prisma);
    await expect(service.applyRedemption(params)).resolves.toBeUndefined();
  });

  it('rethrows non-P2002 errors', async () => {
    const prisma = makeApplyPrisma();
    prisma.$transaction.mockRejectedValue(new Error('db down'));
    const service = await buildApply(prisma);
    await expect(service.applyRedemption(params)).rejects.toThrow('db down');
  });
});

describe('LoyaltyService.reverseRedemption', () => {
  function makeReversePrisma() {
    return {
      loyaltyTransaction: { findFirst: vi.fn(), create: vi.fn() },
      customer: { update: vi.fn() },
      $transaction: vi.fn(),
    };
  }
  async function buildReverse(prisma: ReturnType<typeof makeReversePrisma>) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        LoyaltyService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: { get: vi.fn(), set: vi.fn(), del: vi.fn() } },
        { provide: StorefrontCacheService, useValue: { invalidateOrg: vi.fn() } },
      ],
    }).compile();
    return moduleRef.get(LoyaltyService);
  }

  it('does nothing when there was no redemption', async () => {
    const prisma = makeReversePrisma();
    prisma.loyaltyTransaction.findFirst.mockResolvedValue(null);
    const service = await buildReverse(prisma);
    await service.reverseRedemption('o1');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('credits the redeemed points back in one transaction', async () => {
    const prisma = makeReversePrisma();
    prisma.loyaltyTransaction.findFirst.mockResolvedValue({ customerId: 'c1', delta: -200, rewardId: 'rw_1' });
    prisma.$transaction.mockResolvedValue([]);
    const service = await buildReverse(prisma);
    await service.reverseRedemption('o1');
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });

  it('is a no-op when the reversal already exists (P2002)', async () => {
    const prisma = makeReversePrisma();
    prisma.loyaltyTransaction.findFirst.mockResolvedValue({ customerId: 'c1', delta: -200, rewardId: 'rw_1' });
    const { Prisma } = await import('../generated/prisma/client.js');
    prisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    const service = await buildReverse(prisma);
    await expect(service.reverseRedemption('o1')).resolves.toBeUndefined();
  });
});
