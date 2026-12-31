import { Test } from '@nestjs/testing';
import { ShopperService } from './shopper.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SHOPPER_CLERK_CLIENT } from './shopper-clerk.provider.js';

function makePrismaMock() {
  return {
    customer: { findFirst: vi.fn(), findMany: vi.fn() },
  };
}

describe('ShopperService.getLoyaltyForOrg', () => {
  let service: ShopperService;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        ShopperService,
        { provide: PrismaService, useValue: prisma },
        { provide: SHOPPER_CLERK_CLIENT, useValue: { users: { getUser: vi.fn() } } },
      ],
    }).compile();
    service = moduleRef.get(ShopperService);
  });

  it('scopes the query to BOTH accountId and organizationId (no cross-org leak)', async () => {
    prisma.customer.findFirst.mockResolvedValue({
      id: 'cust_1',
      loyaltyPoints: 42,
      totalOrders: 3,
      totalSpentInCents: 5000,
    });

    const rows = await service.getLoyaltyForOrg('acct_1', 'org_1');

    expect(prisma.customer.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { accountId: 'acct_1', organizationId: 'org_1' } }),
    );
    expect(rows).toEqual([
      {
        customerId: 'cust_1',
        organizationId: 'org_1',
        loyaltyPoints: 42,
        totalOrders: 3,
        totalSpentInCents: 5000,
      },
    ]);
  });

  it('returns an empty array when the shopper has no Customer row at this org', async () => {
    // A shopper who has never ordered here. The storefront treats this absence
    // as a 0 balance — the badge still renders "0 pts", which is the bug report.
    prisma.customer.findFirst.mockResolvedValue(null);

    const rows = await service.getLoyaltyForOrg('acct_1', 'org_1');

    expect(rows).toEqual([]);
  });
});

describe('ShopperService.getRedeemableRewardsForOrg', () => {
  function makeRewardsPrisma() {
    return {
      loyaltyProgram: { findUnique: vi.fn() },
      customer: { findFirst: vi.fn() },
      loyaltyReward: { findMany: vi.fn() },
      posStock: { findFirst: vi.fn().mockResolvedValue(null) },
    };
  }
  async function buildRewards(prisma: ReturnType<typeof makeRewardsPrisma>) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        ShopperService,
        { provide: PrismaService, useValue: prisma },
        { provide: SHOPPER_CLERK_CLIENT, useValue: { users: { getUser: vi.fn() } } },
      ],
    }).compile();
    return moduleRef.get(ShopperService);
  }

  it('returns empty when the program is inactive', async () => {
    const prisma = makeRewardsPrisma();
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'p1', isActive: false });
    const service = await buildRewards(prisma);
    await expect(service.getRedeemableRewardsForOrg('acct_1', 'org_1')).resolves.toEqual({
      loyaltyPoints: 0,
      rewards: [],
    });
  });

  it('flags affordability against the balance', async () => {
    const prisma = makeRewardsPrisma();
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'p1', isActive: true });
    prisma.customer.findFirst.mockResolvedValue({ loyaltyPoints: 250 });
    prisma.loyaltyReward.findMany.mockResolvedValue([
      { id: 'rw_1', name: 'Garlic Bread', pointCost: 200, menuItemId: 'mi_1' },
      { id: 'rw_2', name: 'Free Pho', pointCost: 600, menuItemId: 'mi_2' },
    ]);
    const service = await buildRewards(prisma);
    const result = await service.getRedeemableRewardsForOrg('acct_1', 'org_1');
    expect(result.loyaltyPoints).toBe(250);
    expect(result.rewards).toEqual([
      { id: 'rw_1', name: 'Garlic Bread', pointCost: 200, menuItemId: 'mi_1', affordable: true },
      { id: 'rw_2', name: 'Free Pho', pointCost: 600, menuItemId: 'mi_2', affordable: false },
    ]);
  });
});

describe('ShopperService — which email can link a customer row', () => {
  function build(status: string) {
    const prisma = {
      customer: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    };
    const primaryEmailAddress = { emailAddress: 'jo@example.com', verification: { status } };
    const clerk = { users: { getUser: vi.fn().mockResolvedValue({ id: 'acct_1', primaryEmailAddress }) } };
    return { prisma, service: new ShopperService(prisma as never, clerk as never) };
  }

  it('returns the email once Clerk has verified it', async () => {
    await expect(build('verified').service.getVerifiedEmail('acct_1')).resolves.toBe('jo@example.com');
  });

  it('refuses an unverified email, and marketing opt-in links nothing with it', async () => {
    const { prisma, service } = build('unverified');
    await expect(service.getVerifiedEmail('acct_1')).resolves.toBeNull();
    await expect(service.setMarketingOptIn('acct_1', 'org_1', 'profile')).rejects.toThrow('no verified email');
    expect(prisma.customer.update).not.toHaveBeenCalled();
    expect(prisma.customer.create).not.toHaveBeenCalled();
  });
});
