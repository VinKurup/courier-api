import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, Restaurant } from 'src/generated/prisma/client';

// Edmonton city center — placeholder for the pilot until we add geocoding.
// See CreateRestaurantDto + DispatchService.getDeliveryQuote for context.
const PILOT_DEFAULT_LAT = 53.5461;
const PILOT_DEFAULT_LNG = -113.4938;

function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40);
}

@Injectable()
export class RestaurantsService {
  constructor(private prisma: PrismaService) {}

  async create(data: Omit<Prisma.RestaurantUncheckedCreateInput, 'lat' | 'lng'> & {
    lat?: number;
    lng?: number;
  }): Promise<Restaurant> {
    return this.prisma.restaurant.create({
      data: {
        ...data,
        lat: data.lat ?? PILOT_DEFAULT_LAT,
        lng: data.lng ?? PILOT_DEFAULT_LNG,
      },
    });
  }

  /**
   * Idempotently ensures a Storefront row exists for the org. Run after
   * Restaurant creation so the storefront agent / custom-domain endpoints
   * have something to upsert against. Subdomain derives from the restaurant
   * name; on collision we append a short random suffix (bounded retry).
   */
  async ensureStorefront(organizationId: string, restaurantName: string) {
    const existing = await this.prisma.storefront.findUnique({
      where: { organizationId },
    });
    if (existing) return existing;

    const base = slugify(restaurantName) || organizationId.slice(-8);
    let subdomain = base;
    for (let i = 0; i < 5; i++) {
      const taken = await this.prisma.storefront.findUnique({
        where: { subdomain },
      });
      if (!taken) break;
      subdomain = `${base}-${Math.random().toString(36).slice(2, 6)}`;
    }
    return this.prisma.storefront.create({
      data: { organizationId, subdomain, isLive: false },
    });
  }

  async findAll(organizationId: string): Promise<Restaurant[]> {
    return this.prisma.restaurant.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findAllActive(): Promise<Restaurant[]> {
    return this.prisma.restaurant.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });
  }

  async findByIdPublic(id: string): Promise<Restaurant | null> {
    return this.prisma.restaurant.findFirst({
      where: { id, isActive: true },
    });
  }

  async findBySlugPublic(slug: string) {
    return this.prisma.restaurant.findFirst({
      where: { slug, isActive: true },
      include: {
        organization: {
          select: {
            id: true,
            brandProfile: true,
            assets: true,
            storefront: true,
          },
        },
      },
    });
  }

  async getMenuCategories(restaurantId: string) {
    return this.prisma.menuCategory.findMany({
      where: { restaurantId, isActive: true },
      include: {
        items: {
          include: {
            item: {
              include: {
                modifierGroups: {
                  include: { group: { include: { modifiers: { where: { isAvailable: true }, orderBy: { sortOrder: 'asc' } } } } },
                  orderBy: { sortOrder: 'asc' },
                },
              },
            },
          },
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async reorderCategories(
    restaurantId: string,
    organizationId: string,
    categoryIds: string[],
  ) {
    await this.prisma.restaurant.findFirstOrThrow({
      where: { id: restaurantId, organizationId },
    });
    await this.prisma.$transaction(
      categoryIds.map((id, index) =>
        this.prisma.menuCategory.update({
          where: { id },
          data: { sortOrder: index },
        }),
      ),
    );
  }

  async reorderCategoryItems(
    categoryId: string,
    organizationId: string,
    itemIds: string[],
  ) {
    const category = await this.prisma.menuCategory.findFirstOrThrow({
      where: { id: categoryId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (category.restaurant.organizationId !== organizationId) {
      throw new Error('Unauthorized');
    }
    await this.prisma.$transaction(
      itemIds.map((itemId, index) =>
        this.prisma.menuCategoryItem.updateMany({
          where: { categoryId, itemId },
          data: { sortOrder: index },
        }),
      ),
    );
  }

  async updateMenuItemStatus(
    itemId: string,
    organizationId: string,
    status: 'ACTIVE' | 'OUT_OF_STOCK',
  ) {
    const item = await this.prisma.menuItem.findFirst({
      where: { id: itemId, organizationId },
    });
    if (!item) {
      throw new NotFoundException(`Menu item ${itemId} not found`);
    }
    return this.prisma.menuItem.update({
      where: { id: itemId },
      data: { status },
    });
  }

  async findOne(id: string, organizationId: string): Promise<Restaurant | null> {
    return this.prisma.restaurant.findFirst({
      where: { id, organizationId },
    });
  }

  async update(
    id: string,
    organizationId: string,
    data: Prisma.RestaurantUpdateInput,
  ): Promise<Restaurant> {
    // Ensure the restaurant belongs to this org
    await this.prisma.restaurant.findFirstOrThrow({
      where: { id, organizationId },
    });
    return this.prisma.restaurant.update({ where: { id }, data });
  }

  async remove(id: string, organizationId: string): Promise<Restaurant> {
    await this.prisma.restaurant.findFirstOrThrow({
      where: { id, organizationId },
    });
    return this.prisma.restaurant.delete({ where: { id } });
  }
}
