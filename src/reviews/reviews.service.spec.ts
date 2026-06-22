import { Test } from '@nestjs/testing';
import { OrderStatus, OrderType } from '../generated/prisma/client';
import { ReviewsService } from './reviews.service';
import { PrismaService } from '../prisma/prisma.service';

function makePrismaMock() {
  return {
    customer: { findFirst: vi.fn() },
    order: { findMany: vi.fn(), findUnique: vi.fn() },
    review: { findUnique: vi.fn(), create: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  };
}

async function build(prisma: ReturnType<typeof makePrismaMock>) {
  const moduleRef = await Test.createTestingModule({
    providers: [ReviewsService, { provide: PrismaService, useValue: prisma }],
  }).compile();
  return moduleRef.get(ReviewsService);
}

describe('ReviewsService.getEligibleOrders', () => {
  it('returns [] when the shopper has no Customer row at this org', async () => {
    const prisma = makePrismaMock();
    prisma.customer.findFirst.mockResolvedValue(null);
    const service = await build(prisma);

    const rows = await service.getEligibleOrders('shopper_1', 'org_1');

    expect(rows).toEqual([]);
    expect(prisma.customer.findFirst).toHaveBeenCalledWith({
      where: { accountId: 'shopper_1', organizationId: 'org_1' },
      select: { id: true },
    });
  });

  it('returns only received, not-yet-reviewed orders for the customer', async () => {
    const prisma = makePrismaMock();
    prisma.customer.findFirst.mockResolvedValue({ id: 'cust_1' });
    prisma.order.findMany.mockResolvedValue([
      { id: 'o1', orderNumber: 11, type: OrderType.PICKUP, status: OrderStatus.PICKED_UP, createdAt: new Date('2026-06-20'), review: null },
      { id: 'o2', orderNumber: 12, type: OrderType.DELIVERY, status: OrderStatus.PICKED_UP, createdAt: new Date('2026-06-21'), review: null },
      { id: 'o3', orderNumber: 13, type: OrderType.DELIVERY, status: OrderStatus.DELIVERED, createdAt: new Date('2026-06-22'), review: { id: 'r1' } },
    ]);
    const service = await build(prisma);

    const rows = await service.getEligibleOrders('shopper_1', 'org_1');

    // o1 included (pickup received), o2 excluded (delivery not received by customer),
    // o3 excluded (already reviewed).
    expect(rows).toEqual([{ orderId: 'o1', orderNumber: 11 }]);
  });
});
