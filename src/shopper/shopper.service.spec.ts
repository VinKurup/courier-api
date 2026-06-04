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
