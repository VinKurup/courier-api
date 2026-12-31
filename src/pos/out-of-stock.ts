import type { Prisma } from 'src/generated/prisma/client';
import type { PosStockDto } from './dto/pos-stock.dto';

/** The POS's own ids. */
export interface OutOfStock {
  dishIds: string[];
  optionIds: string[];
}

/** What the restaurant's POS says is out of stock right now. Empty when it has no POS. */
export async function getOutOfStock(
  db: Pick<Prisma.TransactionClient, 'posStock'>,
  restaurant: Prisma.RestaurantWhereInput,
  now: Date = new Date(),
): Promise<OutOfStock> {
  const row = await db.posStock.findFirst({ where: { restaurant: { ...restaurant, posEnabled: true } } });
  if (!row) return { dishIds: [], optionIds: [] };
  const stock = row.stock as unknown as PosStockDto;
  const idsOut = (entries: PosStockDto['dishes']) =>
    entries.filter((e) => e.until === null || new Date(e.until) > now).map((e) => e.id);
  return { dishIds: idsOut(stock.dishes), optionIds: idsOut(stock.options) };
}
