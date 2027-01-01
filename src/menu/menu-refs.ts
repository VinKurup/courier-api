import { NotFoundException } from '@nestjs/common';
import type { Prisma } from 'src/generated/prisma/client';

/** Ids to link come from the caller, and a foreign key only proves that they exist, not whose they are. */
export async function assertMenuRefs(
  db: Pick<Prisma.TransactionClient, 'menuCategory' | 'menuItem' | 'modifierGroup'>,
  organizationId: string,
  refs: { categoryIds?: string[]; itemIds?: string[]; modifierGroupIds?: string[] },
): Promise<void> {
  const { categoryIds = [], itemIds = [], modifierGroupIds = [] } = refs;
  const select = { id: true };
  if (categoryIds.length > 0) {
    const where = { id: { in: categoryIds }, restaurant: { organizationId } };
    assertAllFound('Categories', categoryIds, await db.menuCategory.findMany({ where, select }));
  }
  if (itemIds.length > 0) {
    const where = { id: { in: itemIds }, organizationId };
    assertAllFound('Menu items', itemIds, await db.menuItem.findMany({ where, select }));
  }
  if (modifierGroupIds.length > 0) {
    const where = { id: { in: modifierGroupIds }, organizationId };
    assertAllFound('Modifier groups', modifierGroupIds, await db.modifierGroup.findMany({ where, select }));
  }
}

function assertAllFound(label: string, ids: string[], found: { id: string }[]): void {
  const foundIds = new Set(found.map((row) => row.id));
  const missing = ids.filter((id) => !foundIds.has(id));
  if (missing.length > 0) throw new NotFoundException(`${label} not found: ${missing.join(', ')}`);
}
