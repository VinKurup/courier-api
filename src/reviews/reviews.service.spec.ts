import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OrderStatus, OrderType, ReviewStatus } from '../generated/prisma/client';
import { ReviewsService } from './reviews.service';
import { PrismaService } from '../prisma/prisma.service';

function makePrismaMock() {
  return {
    customer: { findFirst: vi.fn() },
    order: { findMany: vi.fn(), findUnique: vi.fn() },
    review: { findUnique: vi.fn(), create: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    storefront: { findUnique: vi.fn() },
    restaurant: { findFirst: vi.fn() },
    coupon: { findFirst: vi.fn() },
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

describe('ReviewsService.createReview', () => {
  const baseOrder = {
    id: 'o1',
    orderNumber: 11,
    type: OrderType.PICKUP,
    status: OrderStatus.PICKED_UP,
    restaurantId: 'rest_1',
    customerId: 'cust_1',
  };

  function prismaWithCustomerAndOrder() {
    const prisma = makePrismaMock();
    prisma.customer.findFirst.mockResolvedValue({ id: 'cust_1' });
    prisma.order.findUnique.mockResolvedValue(baseOrder);
    prisma.review.findUnique.mockResolvedValue(null);
    prisma.review.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'rev_1', ...data }));
    return prisma;
  }

  it('publishes a clean review and scopes it to the order/customer/org', async () => {
    const prisma = prismaWithCustomerAndOrder();
    const service = await build(prisma);

    const result = await service.createReview('shopper_1', 'org_1', {
      orderId: 'o1',
      rating: 5,
      text: 'Great food',
    });

    expect(prisma.review.create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org_1',
        restaurantId: 'rest_1',
        customerId: 'cust_1',
        orderId: 'o1',
        rating: 5,
        text: 'Great food',
        status: ReviewStatus.PUBLISHED,
      },
    });
    expect(result.status).toBe(ReviewStatus.PUBLISHED);
  });

  it('holds a profane review for moderation', async () => {
    const prisma = prismaWithCustomerAndOrder();
    const service = await build(prisma);

    const result = await service.createReview('shopper_1', 'org_1', {
      orderId: 'o1',
      rating: 1,
      text: 'this was shit',
    });

    expect(result.status).toBe(ReviewStatus.PENDING_MODERATION);
    expect(prisma.review.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: ReviewStatus.PENDING_MODERATION }) }),
    );
  });

  it('rejects when the order is not the customer’s', async () => {
    const prisma = prismaWithCustomerAndOrder();
    prisma.order.findUnique.mockResolvedValue({ ...baseOrder, customerId: 'someone_else' });
    const service = await build(prisma);

    await expect(
      service.createReview('shopper_1', 'org_1', { orderId: 'o1', rating: 5, text: 'ok' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects when the order has not been received yet', async () => {
    const prisma = prismaWithCustomerAndOrder();
    prisma.order.findUnique.mockResolvedValue({ ...baseOrder, type: OrderType.DELIVERY, status: OrderStatus.PICKED_UP });
    const service = await build(prisma);

    await expect(
      service.createReview('shopper_1', 'org_1', { orderId: 'o1', rating: 5, text: 'ok' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a second review for the same order', async () => {
    const prisma = prismaWithCustomerAndOrder();
    prisma.review.findUnique.mockResolvedValue({ id: 'existing' });
    const service = await build(prisma);

    await expect(
      service.createReview('shopper_1', 'org_1', { orderId: 'o1', rating: 5, text: 'ok' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects when the shopper has no Customer row at this org', async () => {
    const prisma = prismaWithCustomerAndOrder();
    prisma.customer.findFirst.mockResolvedValue(null);
    const service = await build(prisma);

    await expect(
      service.createReview('shopper_1', 'org_1', { orderId: 'o1', rating: 5, text: 'ok' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps a unique-constraint race (P2002) on create to ConflictException', async () => {
    const prisma = prismaWithCustomerAndOrder();
    // Pre-check passes (no existing review), but the insert loses the race.
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    prisma.review.create.mockRejectedValue(p2002);
    const service = await build(prisma);

    await expect(
      service.createReview('shopper_1', 'org_1', { orderId: 'o1', rating: 5, text: 'ok' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('ReviewsService.listPublicForRestaurant', () => {
  it('returns recent PUBLISHED reviews above the display floor, capped', async () => {
    const prisma = makePrismaMock();
    prisma.review.findMany.mockResolvedValue([
      { id: 'r1', rating: 5, text: 'Loved it', createdAt: new Date('2026-06-22'), customer: { firstName: 'Ada' } },
    ]);
    const service = await build(prisma);

    const rows = await service.listPublicForRestaurant('rest_1', 3, 10);

    expect(prisma.review.findMany).toHaveBeenCalledWith({
      where: { restaurantId: 'rest_1', status: ReviewStatus.PUBLISHED, rating: { gte: 3 } },
      select: { id: true, rating: true, text: true, createdAt: true, customer: { select: { firstName: true } } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    expect(rows).toEqual([
      { id: 'r1', rating: 5, text: 'Loved it', createdAt: new Date('2026-06-22'), authorFirstName: 'Ada' },
    ]);
  });
});

describe('ReviewsService.listPublicByHost', () => {
  it('resolves the host then lists the showcase with the restaurant floor', async () => {
    const prisma = makePrismaMock();
    prisma.review.findMany.mockResolvedValue([]);
    const service = await build(prisma);
    vi.spyOn(service as any, 'resolveRestaurantByHost').mockResolvedValue({ restaurantId: 'rest_1', minRating: 4, organizationId: 'org_1' });

    await service.listPublicByHost('joes.runyourtable.com', 10);

    expect(prisma.review.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { restaurantId: 'rest_1', status: ReviewStatus.PUBLISHED, rating: { gte: 4 } },
        take: 10,
      }),
    );
  });

  it('returns [] for an unknown host', async () => {
    const prisma = makePrismaMock();
    const service = await build(prisma);
    vi.spyOn(service as any, 'resolveRestaurantByHost').mockResolvedValue(null);

    const rows = await service.listPublicByHost('nope.example.com', 10);
    expect(rows).toEqual([]);
  });
});

describe('ReviewsService.getActiveReviewRewardLabel', () => {
  it('returns a formatted label for the active hasReviewed coupon', async () => {
    const prisma = makePrismaMock();
    prisma.coupon.findFirst.mockResolvedValue({ discountType: 'PERCENTAGE', discountValue: 10 });
    const service = await build(prisma);
    vi.spyOn(service as any, 'resolveRestaurantByHost').mockResolvedValue({ restaurantId: 'rest_1', minRating: 1, organizationId: 'org_1' });

    const label = await service.getActiveReviewRewardLabel('joes.runyourtable.com');
    expect(label).toBe('10% off your next order');
  });

  it('returns null when no review-reward coupon is active', async () => {
    const prisma = makePrismaMock();
    prisma.coupon.findFirst.mockResolvedValue(null);
    const service = await build(prisma);
    vi.spyOn(service as any, 'resolveRestaurantByHost').mockResolvedValue({ restaurantId: 'rest_1', minRating: 1, organizationId: 'org_1' });

    expect(await service.getActiveReviewRewardLabel('joes.runyourtable.com')).toBeNull();
  });
});

describe('ReviewsService moderation', () => {
  it('lists PENDING_MODERATION reviews for an org', async () => {
    const prisma = makePrismaMock();
    prisma.review.findMany.mockResolvedValue([]);
    const service = await build(prisma);

    await service.listPendingForOrg('org_1');

    expect(prisma.review.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org_1', status: ReviewStatus.PENDING_MODERATION },
      select: { id: true, rating: true, text: true, createdAt: true, customer: { select: { firstName: true } } },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('setStatus scopes the update to the org (no cross-org writes)', async () => {
    const prisma = makePrismaMock();
    prisma.review.update.mockResolvedValue({ id: 'r1', status: ReviewStatus.HIDDEN });
    const service = await build(prisma);

    await service.setStatus('org_1', 'r1', ReviewStatus.HIDDEN);

    expect(prisma.review.update).toHaveBeenCalledWith({
      where: { id: 'r1', organizationId: 'org_1' },
      data: { status: ReviewStatus.HIDDEN },
      select: { id: true, status: true },
    });
  });
});
