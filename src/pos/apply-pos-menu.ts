import { isDeepStrictEqual } from 'node:util';
import { MenuItemStatus, Prisma } from 'src/generated/prisma/client';
import type { PosMenuDto } from './dto/pos-menu.dto';

/** Menus are synced in one transaction; the first one writes every dish. */
export const POS_MENU_TX = { timeout: 30_000, maxWait: 10_000 };

const nameKey = (name: string) => name.trim().toLowerCase();
const differs = (row: object, data: object) =>
  Object.entries(data).some(([key, value]) => !isDeepStrictEqual((row as Record<string, unknown>)[key], value));

/**
 * Finds our row for each POS entry: by the POS's id, or else by name among rows
 * that aren't linked to the POS yet, so a dish from the old menu keeps its photo,
 * description and rewards. A name that isn't unique on both sides is not matched.
 */
function matchRows<T extends { name: string; externalId: string | null; archivedAt?: Date | null }>(
  rows: T[],
  entries: { id: string; name: string }[],
): Map<string, T> {
  const byExternalId = new Map(rows.filter((r) => r.externalId).map((r) => [r.externalId!, r]));
  const unlinked = rows.filter((r) => !r.externalId && !r.archivedAt);
  const matches = new Map<string, T>();
  for (const { id, name } of entries) {
    const sameName = unlinked.filter((r) => nameKey(r.name) === nameKey(name));
    const isOnly = sameName.length === 1 && entries.filter((e) => nameKey(e.name) === nameKey(name)).length === 1;
    const row = byExternalId.get(id) ?? (isOnly ? sameName[0] : undefined);
    if (row) matches.set(id, row);
  }
  return matches;
}

/**
 * Makes the restaurant's online menu equal to the POS's menu. What the POS left
 * out is hidden, not deleted, so it can come back with its photo and description.
 * Never touches photos and descriptions, or what the POS says is out of stock.
 *
 * Dish and option group ids are unique per organization, so only one restaurant
 * of an organization can have a POS.
 *
 * Returns the names of the dishes that went offline.
 */
export async function applyPosMenu(
  tx: Prisma.TransactionClient,
  restaurant: { id: string; organizationId: string },
  menu: PosMenuDto,
): Promise<string[]> {
  const { id: restaurantId, organizationId } = restaurant;
  const now = new Date();

  // ── Groups ──
  const categories = await tx.menuCategory.findMany({ where: { restaurantId } });
  const categoryMatches = matchRows(categories, menu.groups);
  const categoryIds = new Map<string, string>();
  for (const [sortOrder, group] of menu.groups.entries()) {
    const data = {
      externalId: group.id,
      name: group.name,
      sortOrder,
      isActive: true,
      isOrderable: true,
      availableFrom: null,
      availableTo: null,
    };
    let row = categoryMatches.get(group.id);
    if (!row) row = await tx.menuCategory.create({ data: { ...data, restaurantId } });
    else if (differs(row, data)) await tx.menuCategory.update({ where: { id: row.id }, data });
    categoryIds.set(group.id, row.id);
  }
  await tx.menuCategory.updateMany({
    where: { restaurantId, isActive: true, id: { notIn: [...categoryIds.values()] } },
    data: { isActive: false },
  });

  // ── Option groups and options ──
  const optionGroupRows = await tx.modifierGroup.findMany({ where: { organizationId, externalId: { not: null } } });
  const optionGroupByExternalId = new Map(optionGroupRows.map((g) => [g.externalId, g]));
  const optionGroupIds = new Map<string, string>();
  for (const group of menu.optionGroups) {
    const data = { externalId: group.id, name: group.name, minSelections: group.min, maxSelections: group.max };
    let row = optionGroupByExternalId.get(group.id);
    if (!row) row = await tx.modifierGroup.create({ data: { ...data, organizationId } });
    else if (differs(row, data)) await tx.modifierGroup.update({ where: { id: row.id }, data });
    optionGroupIds.set(group.id, row.id);
  }

  const optionRows = await tx.modifier.findMany({ where: { group: { organizationId }, externalId: { not: null } } });
  const optionByExternalId = new Map(optionRows.map((o) => [o.externalId, o]));
  const newOptions: Prisma.ModifierCreateManyInput[] = [];
  for (const group of menu.optionGroups) {
    for (const [sortOrder, option] of group.options.entries()) {
      const data = {
        externalId: option.id,
        groupId: optionGroupIds.get(group.id)!,
        name: option.name,
        priceInCents: option.price,
        isDefault: option.preselected,
        isAvailable: true,
        sortOrder,
        archivedAt: null,
      };
      const row = optionByExternalId.get(option.id);
      if (!row) newOptions.push(data);
      else if (differs(row, data)) await tx.modifier.update({ where: { id: row.id }, data });
      optionByExternalId.delete(option.id);
    }
  }
  await tx.modifier.createMany({ data: newOptions });
  // What is still in the map isn't on the menu any more.
  await tx.modifier.updateMany({
    where: { id: { in: [...optionByExternalId.values()].map((o) => o.id) }, archivedAt: null },
    data: { archivedAt: now },
  });

  // ── Dishes ──
  const taxById = new Map(menu.taxRates.map(({ id, name, percent }) => [id, { id, name, percent }]));
  const dishRows = await tx.menuItem.findMany({ where: { organizationId } });
  const dishMatches = matchRows(dishRows, menu.dishes);
  const dishIds = new Map<string, string>();
  const newDishes: Prisma.MenuItemCreateManyInput[] = [];
  for (const dish of menu.dishes) {
    const data = {
      externalId: dish.id,
      name: dish.name,
      priceInCents: dish.price,
      compareAtPriceInCents: null,
      taxes: dish.taxRateIds.map((id) => taxById.get(id)!),
      // What is out of stock is kept apart, in PosStock.
      status: MenuItemStatus.ACTIVE,
      archivedAt: null,
    };
    const row = dishMatches.get(dish.id);
    if (!row) {
      newDishes.push({ ...data, organizationId });
      continue;
    }
    if (differs(row, data)) await tx.menuItem.update({ where: { id: row.id }, data });
    dishIds.set(dish.id, row.id);
  }
  const created = await tx.menuItem.createManyAndReturn({ data: newDishes, select: { id: true, externalId: true } });
  for (const { id, externalId } of created) dishIds.set(externalId!, id);

  const onMenu = [...dishIds.values()];
  const offline = await tx.menuItem.findMany({
    where: { archivedAt: null, id: { notIn: onMenu }, categories: { some: { category: { restaurantId } } } },
    select: { id: true, name: true },
  });
  await tx.menuItem.updateMany({ where: { id: { in: offline.map((d) => d.id) } }, data: { archivedAt: now } });

  // ── Which dish is in which group, and which options it has ──
  await tx.menuCategoryItem.deleteMany({ where: { category: { restaurantId } } });
  await tx.menuCategoryItem.createMany({
    data: menu.dishes.map((dish, sortOrder) => ({
      categoryId: categoryIds.get(dish.groupId)!,
      itemId: dishIds.get(dish.id)!,
      sortOrder,
    })),
  });
  await tx.menuItemModifierGroup.deleteMany({ where: { itemId: { in: onMenu } } });
  await tx.menuItemModifierGroup.createMany({
    data: menu.dishes.flatMap((dish) =>
      dish.optionGroupIds.map((id, sortOrder) => ({
        itemId: dishIds.get(dish.id)!,
        groupId: optionGroupIds.get(id)!,
        sortOrder,
      })),
    ),
  });

  return offline.map((d) => d.name);
}

/**
 * The last menu the POS sent, or null. Locks the row until the transaction ends,
 * so a new menu and turning the POS on can't pass each other.
 */
export async function lockPosMenu(tx: Prisma.TransactionClient, restaurantId: string): Promise<PosMenuDto | null> {
  const rows = await tx.$queryRaw<{ menu: PosMenuDto }[]>`
    SELECT "menu" FROM "PosMenu" WHERE "restaurantId" = ${restaurantId} FOR UPDATE`;
  return rows[0]?.menu ?? null;
}
