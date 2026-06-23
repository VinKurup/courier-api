import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ReviewStatus } from '../generated/prisma/client';
import { RECEIVED_CANDIDATE_STATUSES, wasReceivedByCustomer } from './review-eligibility';
import { containsProfanity } from './profanity';
import { formatRewardLabel } from './review-reward';
import { verifyOrderToken } from './review-token';

@Injectable()
export class ReviewsService {
  private readonly baseDomain: string;

  constructor(private prisma: PrismaService) {
    this.baseDomain = (process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com').toLowerCase();
  }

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

  /**
   * Public entry point for the storefront `reviews` section. Resolves the
   * request host to a restaurant (+ its display floor) the same way the
   * storefront-by-host endpoint does, then returns the showcase. Unknown host
   * → empty list (never an error — the section just renders nothing).
   */
  async listPublicByHost(host: string, limit: number) {
    const resolved = await this.resolveRestaurantByHost(host);
    if (!resolved) return [];
    return this.listPublicForRestaurant(resolved.restaurantId, resolved.minRating, limit);
  }

  /**
   * The label for the receipt CTA: the active coupon at this host whose
   * customerEligibility includes hasReviewed, formatted as a phrase. Null when
   * no such promo is live — the receipt then shows a plain review invite.
   */
  async getActiveReviewRewardLabel(host: string): Promise<string | null> {
    const resolved = await this.resolveRestaurantByHost(host);
    if (!resolved) return null;

    const now = new Date();
    const coupon = await this.prisma.coupon.findFirst({
      where: {
        organizationId: resolved.organizationId,
        isActive: true,
        customerEligibility: { path: ['hasReviewed'], equals: true },
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] }],
      },
      select: { discountType: true, discountValue: true },
      orderBy: { discountValue: 'desc' },
    });
    if (!coupon) return null;
    return formatRewardLabel(coupon);
  }

  /**
   * Mirror of StorefrontsService host resolution: lowercase + strip port, match
   * Storefront.customDomain (www → apex fallback) else a subdomain of
   * STOREFRONT_BASE_DOMAIN, gate on isLive, then the org's primary active
   * restaurant. Returns the restaurant's review-display floor too. Unknown /
   * unlive host → null. organizationId is returned for a later task to reuse.
   */
  private async resolveRestaurantByHost(
    rawHost: string,
  ): Promise<{ restaurantId: string; minRating: number; organizationId: string } | null> {
    const host = rawHost.toLowerCase().split(':')[0];
    if (!host) return null;

    const storefront = await this.lookupStorefront(host);
    if (!storefront || !storefront.isLive) return null;

    const restaurant = await this.prisma.restaurant.findFirst({
      where: { organizationId: storefront.organizationId, isActive: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true, reviewDisplayMinRating: true },
    });
    if (!restaurant) return null;

    return {
      restaurantId: restaurant.id,
      minRating: restaurant.reviewDisplayMinRating,
      organizationId: storefront.organizationId,
    };
  }

  /**
   * Host → Storefront. Tries customDomain (www variant falls back to apex) then
   * the subdomain of STOREFRONT_BASE_DOMAIN. Replicates StorefrontsService so
   * the reviews showcase resolves hosts identically to GET /storefronts/by-host.
   */
  private async lookupStorefront(host: string) {
    const candidates = host.startsWith('www.') ? [host, host.slice(4)] : [host];
    for (const candidate of candidates) {
      const match = await this.prisma.storefront.findUnique({
        where: { customDomain: candidate },
      });
      if (match) return match;
    }

    const subdomain = this.extractSubdomain(host);
    if (!subdomain) return null;

    return this.prisma.storefront.findUnique({ where: { subdomain } });
  }

  /**
   * Subdomain portion when `host` is a subdomain of the base domain or a
   * `<sub>.localhost` dev hostname. Mirrors StorefrontsService.extractSubdomain.
   */
  private extractSubdomain(host: string): string | null {
    if (host.endsWith('.localhost')) {
      const sub = host.slice(0, -'.localhost'.length);
      return sub || null;
    }
    const suffix = `.${this.baseDomain}`;
    if (host.endsWith(suffix)) {
      const sub = host.slice(0, -suffix.length);
      if (sub && !sub.includes('.')) return sub;
    }
    return null;
  }

  /** Verify a receipt token → orderId (pre-fill hint only). Null if invalid/expired/secret unset. */
  resolveOrderToken(token: string): string | null {
    const secret = process.env.REVIEW_TOKEN_SECRET;
    if (!secret || !token) return null;
    return verifyOrderToken(token, secret, { now: Date.now() });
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
