import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ReviewStatus } from '../generated/prisma/client';
import { RECEIVED_CANDIDATE_STATUSES, wasReceivedByCustomer } from './review-eligibility';
import { containsProfanity } from './profanity';

@Injectable()
export class ReviewsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Orders the signed-in shopper may review at this org: received by the
   * customer and not already reviewed. Empty when the shopper has never ordered
   * here (no Customer row).
   */
  async getEligibleOrders(shopperId: string, organizationId: string): Promise<{ orderId: string; orderNumber: number }[]> {
    const customer = await this.prisma.customer.findFirst({
      where: { accountId: shopperId, organizationId },
      select: { id: true },
    });
    if (!customer) return [];

    const orders = await this.prisma.order.findMany({
      where: {
        customerId: customer.id,
        status: { in: RECEIVED_CANDIDATE_STATUSES },
      },
      select: { id: true, orderNumber: true, type: true, status: true, createdAt: true, review: { select: { id: true } } },
      orderBy: { createdAt: 'desc' },
    });

    return orders
      .filter((o) => o.review == null && wasReceivedByCustomer(o.type, o.status))
      .map((o) => ({ orderId: o.id, orderNumber: o.orderNumber }));
  }

  /**
   * Write a verified-purchase review. The order must belong to the signed-in
   * shopper's customer record at this org, be received, and not already have a
   * review. A profanity hit holds the review for moderation; otherwise it
   * publishes immediately.
   */
  async createReview(
    shopperId: string,
    organizationId: string,
    dto: { orderId: string; rating: number; text: string },
  ): Promise<{ id: string; status: ReviewStatus }> {
    const customer = await this.prisma.customer.findFirst({
      where: { accountId: shopperId, organizationId },
      select: { id: true },
    });
    if (!customer) {
      throw new NotFoundException('No customer record for this shopper at this restaurant');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      select: { id: true, type: true, status: true, restaurantId: true, customerId: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.customerId !== customer.id) {
      throw new ForbiddenException('You can only review your own orders');
    }
    if (!wasReceivedByCustomer(order.type, order.status)) {
      throw new BadRequestException('You can review an order after you have received it');
    }

    const existing = await this.prisma.review.findUnique({
      where: { orderId: dto.orderId },
      select: { id: true },
    });
    if (existing) throw new ConflictException('This order already has a review');

    const status = containsProfanity(dto.text)
      ? ReviewStatus.PENDING_MODERATION
      : ReviewStatus.PUBLISHED;

    let created;
    try {
      created = await this.prisma.review.create({
        data: {
          organizationId,
          restaurantId: order.restaurantId,
          customerId: customer.id,
          orderId: order.id,
          rating: dto.rating,
          text: dto.text,
          status,
        },
      });
    } catch (err) {
      // Concurrent double-submit: the pre-check passed but the unique orderId
      // constraint caught the duplicate. Same outcome as the pre-check path.
      if ((err as { code?: string }).code === 'P2002') {
        throw new ConflictException('This order already has a review');
      }
      throw err;
    }
    return { id: created.id, status: created.status };
  }

  /**
   * Public showcase: most-recent PUBLISHED reviews for a restaurant at or above
   * its display-rating floor, capped at `limit`. No pagination, no aggregate —
   * the storefront is a showcase, not a rating system.
   */
  async listPublicForRestaurant(
    restaurantId: string,
    minRating: number,
    limit: number,
  ): Promise<{ id: string; rating: number; text: string; createdAt: Date; authorFirstName: string }[]> {
    const rows = await this.prisma.review.findMany({
      where: { restaurantId, status: ReviewStatus.PUBLISHED, rating: { gte: minRating } },
      select: { id: true, rating: true, text: true, createdAt: true, customer: { select: { firstName: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((r) => ({
      id: r.id,
      rating: r.rating,
      text: r.text,
      createdAt: r.createdAt,
      authorFirstName: r.customer.firstName,
    }));
  }

  /** Moderation queue: reviews held for the restaurant to allow or hide. */
  async listPendingForOrg(organizationId: string) {
    return this.prisma.review.findMany({
      where: { organizationId, status: ReviewStatus.PENDING_MODERATION },
      select: { id: true, rating: true, text: true, createdAt: true, customer: { select: { firstName: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Publish or hide a review. Scoped to the org so one tenant can't touch another's. */
  async setStatus(organizationId: string, reviewId: string, status: ReviewStatus) {
    return this.prisma.review.update({
      where: { id: reviewId, organizationId },
      data: { status },
      select: { id: true, status: true },
    });
  }
}
