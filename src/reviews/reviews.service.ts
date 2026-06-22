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
}
