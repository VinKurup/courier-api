import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { SHOPPER_CLERK_CLIENT, ShopperClerkClient } from './shopper-clerk.provider';

export interface ShopperProfile {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  imageUrl: string | null;
}

@Injectable()
export class ShopperService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SHOPPER_CLERK_CLIENT) private readonly clerk: ShopperClerkClient,
  ) {}

  async getProfile(accountId: string): Promise<ShopperProfile> {
    const user = await this.clerk.users.getUser(accountId);
    return {
      id: user.id,
      email: user.primaryEmailAddress?.emailAddress ?? null,
      firstName: user.firstName ?? null,
      lastName: user.lastName ?? null,
      imageUrl: user.imageUrl ?? null,
    };
  }

  /** Orders across every restaurant the shopper has placed an order at. */
  async getOrders(accountId: string) {
    return this.prisma.order.findMany({
      where: { customer: { accountId } },
      include: {
        items: { include: { modifiers: true } },
        restaurant: { select: { id: true, name: true, slug: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** One row per restaurant the shopper has a Customer record at. */
  async getLoyalty(accountId: string) {
    const customers = await this.prisma.customer.findMany({
      where: { accountId },
      select: {
        id: true,
        loyaltyPoints: true,
        totalOrders: true,
        totalSpentInCents: true,
        organization: {
          select: {
            id: true,
            restaurants: { select: { id: true, name: true, slug: true } },
          },
        },
      },
    });
    return customers.map((c) => ({
      customerId: c.id,
      organizationId: c.organization.id,
      restaurants: c.organization.restaurants,
      loyaltyPoints: c.loyaltyPoints,
      totalOrders: c.totalOrders,
      totalSpentInCents: c.totalSpentInCents,
    }));
  }
}
