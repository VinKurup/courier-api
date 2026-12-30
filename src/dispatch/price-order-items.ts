import { BadRequestException } from '@nestjs/common';
import { MenuItemStatus, Prisma } from 'src/generated/prisma/client';
import { getOutOfStock } from 'src/pos/out-of-stock';
import { taxRateForDish } from 'src/tax/order-tax';
import type { OrderItemDto } from './dto/create-order.dto';

export interface PricedOrderItem {
  menuItemId: string;
  name: string;
  quantity: number;
  unitPriceInCents: number;
  totalInCents: number;
  taxRatePercent: number;
  notes?: string;
  modifiers: { modifierId: string; name: string; priceInCents: number; quantity: number }[];
}

/** Price of one unit of an order line, extras included. */
export function lineUnitPriceInCents(line: {
  unitPriceInCents: number;
  modifiers: { priceInCents: number; quantity: number }[];
}): number {
  return line.modifiers.reduce((sum, m) => sum + m.priceInCents * m.quantity, line.unitPriceInCents);
}

/**
 * Price a cart from the restaurant's menu. Only ids, quantities and notes are
 * taken from the request; names and prices always come from the database.
 * Throws when an item or option can't be ordered right now.
 */
export async function priceOrderItems(
  tx: Prisma.TransactionClient,
  restaurant: { id: string; province: string; collectsTax: boolean; posEnabled: boolean },
  items: OrderItemDto[],
): Promise<PricedOrderItem[]> {
  if (items.length === 0) throw new BadRequestException('Your cart is empty');

  const menuItems = await tx.menuItem.findMany({
    where: {
      id: { in: items.flatMap((i) => i.menuItemId ?? []) },
      status: MenuItemStatus.ACTIVE,
      archivedAt: null,
      categories: { some: { category: { restaurantId: restaurant.id, isActive: true, isOrderable: true } } },
    },
    include: {
      modifierGroups: {
        include: { group: { include: { modifiers: { where: { isAvailable: true, archivedAt: null } } } } },
      },
    },
  });
  const menuItemById = new Map(menuItems.map((m) => [m.id, m]));

  if (restaurant.posEnabled) {
    const out = await getOutOfStock(tx, { id: restaurant.id });
    for (const m of menuItems) {
      if (m.externalId && out.dishIds.includes(m.externalId)) menuItemById.delete(m.id);
      for (const { group } of m.modifierGroups) {
        group.modifiers = group.modifiers.filter((o) => !o.externalId || !out.optionIds.includes(o.externalId));
      }
    }
  }

  return items.map((item) => {
    const menuItem = item.menuItemId ? menuItemById.get(item.menuItemId) : undefined;
    if (!menuItem) throw new BadRequestException(`${item.name} is no longer available`);

    const groups = menuItem.modifierGroups.map((g) => g.group);
    const modifiers = (item.modifiers ?? []).map((selected) => {
      const modifier = groups.flatMap((g) => g.modifiers).find((m) => m.id === selected.modifierId);
      if (!modifier) throw new BadRequestException(`${selected.name} is no longer available for ${menuItem.name}`);
      return {
        modifierId: modifier.id,
        name: modifier.name,
        priceInCents: modifier.priceInCents,
        quantity: selected.quantity ?? 1,
      };
    });

    for (const group of groups) {
      const ids = new Set(group.modifiers.map((m) => m.id));
      const count = modifiers.reduce((sum, m) => (ids.has(m.modifierId) ? sum + m.quantity : sum), 0);
      if (count < group.minSelections || count > group.maxSelections) {
        throw new BadRequestException(`Please check your choices for ${menuItem.name}: ${group.name}`);
      }
    }

    const line = { unitPriceInCents: menuItem.priceInCents, modifiers };
    return {
      ...line,
      menuItemId: menuItem.id,
      name: menuItem.name,
      quantity: item.quantity,
      totalInCents: lineUnitPriceInCents(line) * item.quantity,
      taxRatePercent: taxRateForDish(restaurant, menuItem),
      notes: item.notes,
    };
  });
}
