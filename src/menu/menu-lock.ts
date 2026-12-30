import { BadRequestException } from '@nestjs/common';
import type { Prisma } from 'src/generated/prisma/client';

const EDITABLE_WITH_POS = new Set(['item_id', 'category_id', 'description', 'image_url']);

/** Photos and descriptions stay ours when a POS owns the menu. */
export function onlyPhotoOrDescription(args: Record<string, unknown>): boolean {
  return Object.keys(args).every((key) => EDITABLE_WITH_POS.has(key));
}

/** With a POS, the menu is changed there: the next menu it sends would undo any change made here. */
export async function assertMenuEditable(
  db: Pick<Prisma.TransactionClient, 'restaurant'>,
  organizationId: string,
): Promise<void> {
  const withPos = await db.restaurant.count({ where: { organizationId, posEnabled: true } });
  if (withPos > 0) {
    throw new BadRequestException(
      "This menu comes from the restaurant's POS, so change it there. Only photos and descriptions can be changed here.",
    );
  }
}
