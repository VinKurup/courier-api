import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorefrontCacheService } from 'src/storefronts/storefront-cache.service';
import { applyPosMenu, POS_MENU_TX } from './apply-pos-menu';
import { parsePosMenu } from './dto/pos-menu.dto';

@Injectable()
export class PosMenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storefrontCache: StorefrontCacheService,
  ) {}

  /** Replaces the menu. Until the POS is turned on it is only stored (see RestaurantsService.update). */
  async replaceMenu(restaurantId: string, body: unknown): Promise<{ savedAt: Date }> {
    const { menu, errors } = parsePosMenu(body);
    if (errors.length > 0) {
      throw new BadRequestException({ code: 'invalid_menu', message: 'The menu was not changed', errors });
    }

    const receivedAt = new Date();
    const data = { menu: menu as unknown as Prisma.InputJsonValue, receivedAt };
    const organizationId = await this.prisma.$transaction(async (tx) => {
      // First, because it locks the row: menus are applied one at a time, and
      // posEnabled is read after a switch that is under way has finished.
      await tx.posMenu.upsert({ where: { restaurantId }, create: { restaurantId, ...data }, update: data });
      const restaurant = await tx.restaurant.findUniqueOrThrow({
        where: { id: restaurantId },
        select: { id: true, organizationId: true, posEnabled: true },
      });
      if (!restaurant.posEnabled) return null;
      await applyPosMenu(tx, restaurant, menu);
      return restaurant.organizationId;
    }, POS_MENU_TX);
    if (organizationId) await this.storefrontCache.invalidateOrg(organizationId);
    return { savedAt: receivedAt };
  }
}
