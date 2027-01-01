import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { OperatingException, OperatingHour, Prisma, Restaurant } from 'src/generated/prisma/client';
import { StorefrontCacheService } from 'src/storefronts/storefront-cache.service';
import { assertMenuEditable } from 'src/menu/menu-lock';
import { getOutOfStock, type OutOfStock } from 'src/pos/out-of-stock';
import { applyPosMenu, lockPosMenu, POS_MENU_TX } from 'src/pos/apply-pos-menu';
import type { CreateOperatingExceptionDto, OperatingHourInput } from './dto/operating-hours.dto';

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
  private readonly logger = new Logger(RestaurantsService.name);

  constructor(
    private prisma: PrismaService,
    private readonly storefrontCache: StorefrontCacheService,
  ) {}

  async create(
    data: Omit<Prisma.RestaurantUncheckedCreateInput, 'lat' | 'lng'> & {
      lat?: number;
      lng?: number;
    },
  ): Promise<Restaurant> {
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
            loyaltyProgram: { select: { isActive: true } },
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
                  include: {
                    group: {
                      include: {
                        modifiers: { where: { isAvailable: true, archivedAt: null }, orderBy: { sortOrder: 'asc' } },
                      },
                    },
                  },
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

  async reorderCategories(restaurantId: string, organizationId: string, categoryIds: string[]) {
    await this.prisma.restaurant.findFirstOrThrow({
      where: { id: restaurantId, organizationId },
    });
    await assertMenuEditable(this.prisma, organizationId);
    await this.prisma.$transaction(
      categoryIds.map((id, index) =>
        this.prisma.menuCategory.updateMany({
          where: { id, restaurantId },
          data: { sortOrder: index },
        }),
      ),
    );
    await this.storefrontCache.invalidateOrg(organizationId);
  }

  async reorderCategoryItems(categoryId: string, organizationId: string, itemIds: string[]) {
    const category = await this.prisma.menuCategory.findFirstOrThrow({
      where: { id: categoryId },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (category.restaurant.organizationId !== organizationId) {
      throw new Error('Unauthorized');
    }
    await assertMenuEditable(this.prisma, organizationId);
    await this.prisma.$transaction(
      itemIds.map((itemId, index) =>
        this.prisma.menuCategoryItem.updateMany({
          where: { categoryId, itemId },
          data: { sortOrder: index },
        }),
      ),
    );
    await this.storefrontCache.invalidateOrg(organizationId);
  }

  /** By the POS's ids. Always empty without a POS, where the menu itself says what is out. */
  async getOutOfStock(restaurantId: string): Promise<OutOfStock> {
    return getOutOfStock(this.prisma, { id: restaurantId });
  }

  async updateMenuItemStatus(itemId: string, organizationId: string, status: 'ACTIVE' | 'OUT_OF_STOCK') {
    const item = await this.prisma.menuItem.findFirst({
      where: { id: itemId, organizationId },
    });
    if (!item) {
      throw new NotFoundException(`Menu item ${itemId} not found`);
    }
    await assertMenuEditable(this.prisma, organizationId);
    const updated = await this.prisma.menuItem.update({
      where: { id: itemId },
      data: { status },
    });
    await this.storefrontCache.invalidateOrg(organizationId);
    return updated;
  }

  async findOne(id: string, organizationId: string): Promise<Restaurant | null> {
    return this.prisma.restaurant.findFirst({
      where: { id, organizationId },
    });
  }

  async update(id: string, organizationId: string, data: Prisma.RestaurantUpdateInput): Promise<Restaurant> {
    // Ensure the restaurant belongs to this org
    const restaurant = await this.prisma.restaurant.findFirstOrThrow({
      where: { id, organizationId },
    });
    const turnsPosOn = data.posEnabled === true && !restaurant.posEnabled;
    const updated = turnsPosOn
      ? await this.turnPosOn(id, organizationId, data)
      : await this.prisma.restaurant.update({ where: { id }, data });
    await this.storefrontCache.invalidateOrg(organizationId);
    return updated;
  }

  /** Orders start going to the POS and its menu goes online, both at the same moment. */
  private async turnPosOn(id: string, organizationId: string, data: Prisma.RestaurantUpdateInput): Promise<Restaurant> {
    return this.prisma.$transaction(async (tx) => {
      const menu = await lockPosMenu(tx, id);
      if (!menu) throw new BadRequestException("The POS hasn't sent its menu yet");
      const updated = await tx.restaurant.update({ where: { id }, data });
      const offline = await applyPosMenu(tx, updated, menu);
      this.logger.log(`POS menu is online for ${id}. Old dishes without a match: ${offline.join(', ') || 'none'}`);
      return updated;
    }, POS_MENU_TX);
  }

  async remove(id: string, organizationId: string): Promise<Restaurant> {
    await this.prisma.restaurant.findFirstOrThrow({
      where: { id, organizationId },
    });
    const removed = await this.prisma.restaurant.delete({ where: { id } });
    await this.storefrontCache.invalidateOrg(organizationId);
    return removed;
  }

  // ─── Operating hours (weekly recurring) ─────────────────────────────────

  async listOperatingHours(restaurantId: string, organizationId: string): Promise<OperatingHour[]> {
    await this.assertRestaurantOwnership(restaurantId, organizationId);
    return this.prisma.operatingHour.findMany({
      where: { restaurantId },
      orderBy: { dayOfWeek: 'asc' },
    });
  }

  /**
   * Bulk-replace weekly hours: drop all existing rows for the restaurant and
   * insert the supplied set in one transaction. Omitting a day means closed.
   */
  async setOperatingHours(
    restaurantId: string,
    organizationId: string,
    hours: OperatingHourInput[],
  ): Promise<OperatingHour[]> {
    await this.assertRestaurantOwnership(restaurantId, organizationId);

    const seen = new Set<string>();
    for (const h of hours) {
      if (seen.has(h.dayOfWeek)) {
        throw new BadRequestException(`Duplicate entry for ${h.dayOfWeek}`);
      }
      seen.add(h.dayOfWeek);
    }

    await this.prisma.$transaction([
      this.prisma.operatingHour.deleteMany({ where: { restaurantId } }),
      ...hours.map((h) =>
        this.prisma.operatingHour.create({
          data: {
            restaurantId,
            dayOfWeek: h.dayOfWeek,
            openTime: h.openTime,
            closeTime: h.closeTime,
            isDelivery: h.isDelivery ?? true,
            isPickup: h.isPickup ?? true,
            isDineIn: h.isDineIn ?? false,
          },
        }),
      ),
    ]);
    await this.storefrontCache.invalidateOrg(organizationId);

    return this.prisma.operatingHour.findMany({
      where: { restaurantId },
      orderBy: { dayOfWeek: 'asc' },
    });
  }

  // ─── Operating exceptions (date-specific holidays / overrides) ──────────

  async listOperatingExceptions(
    restaurantId: string,
    organizationId: string,
    from?: string,
    to?: string,
  ): Promise<OperatingException[]> {
    await this.assertRestaurantOwnership(restaurantId, organizationId);
    const where: Prisma.OperatingExceptionWhereInput = { restaurantId };
    if (from || to) {
      where.date = {};
      if (from) (where.date as Prisma.DateTimeFilter).gte = new Date(`${from}T00:00:00Z`);
      if (to) (where.date as Prisma.DateTimeFilter).lte = new Date(`${to}T00:00:00Z`);
    }
    return this.prisma.operatingException.findMany({
      where,
      orderBy: { date: 'asc' },
    });
  }

  async createOperatingException(
    restaurantId: string,
    organizationId: string,
    input: CreateOperatingExceptionDto,
  ): Promise<OperatingException> {
    await this.assertRestaurantOwnership(restaurantId, organizationId);

    if (!input.isClosed && (!input.openTime || !input.closeTime)) {
      throw new BadRequestException('openTime and closeTime are required when isClosed is false');
    }

    const date = new Date(`${input.date.slice(0, 10)}T00:00:00Z`);
    return this.prisma.operatingException.upsert({
      where: { restaurantId_date: { restaurantId, date } },
      create: {
        restaurantId,
        date,
        isClosed: input.isClosed,
        openTime: input.isClosed ? null : (input.openTime ?? null),
        closeTime: input.isClosed ? null : (input.closeTime ?? null),
        reason: input.reason ?? null,
      },
      update: {
        isClosed: input.isClosed,
        openTime: input.isClosed ? null : (input.openTime ?? null),
        closeTime: input.isClosed ? null : (input.closeTime ?? null),
        reason: input.reason ?? null,
      },
    });
  }

  async deleteOperatingException(
    restaurantId: string,
    organizationId: string,
    exceptionId: string,
  ): Promise<OperatingException> {
    await this.assertRestaurantOwnership(restaurantId, organizationId);
    const existing = await this.prisma.operatingException.findFirst({
      where: { id: exceptionId, restaurantId },
    });
    if (!existing) throw new NotFoundException('Exception not found');
    return this.prisma.operatingException.delete({ where: { id: exceptionId } });
  }

  private async assertRestaurantOwnership(restaurantId: string, organizationId: string) {
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId },
      select: { id: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');
  }
}
