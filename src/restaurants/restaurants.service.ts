import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, Restaurant } from 'src/generated/prisma/client';

@Injectable()
export class RestaurantsService {
  constructor(private prisma: PrismaService) {}

  async create(data: Prisma.RestaurantUncheckedCreateInput): Promise<Restaurant> {
    return this.prisma.restaurant.create({ data });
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
