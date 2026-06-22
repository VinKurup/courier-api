import { OrderType, OrderStatus } from '../generated/prisma/client';

/**
 * True when the CUSTOMER has received the order and may therefore review it.
 * Type-aware: a DELIVERY order that is PICKED_UP is in the courier's hands, not
 * the customer's, so it is not yet reviewable. COMPLETED counts for any type.
 */
export function wasReceivedByCustomer(type: OrderType, status: OrderStatus): boolean {
  if (status === OrderStatus.COMPLETED) return true;
  if (status === OrderStatus.DELIVERED) return true;
  if (status === OrderStatus.PICKED_UP && (type === OrderType.PICKUP || type === OrderType.DINE_IN)) {
    return true;
  }
  return false;
}

/**
 * The set of statuses worth scanning in a DB query before the type-aware filter.
 * Keeps the Prisma `where` cheap; `wasReceivedByCustomer` makes the final call.
 */
export const RECEIVED_CANDIDATE_STATUSES: OrderStatus[] = [
  OrderStatus.PICKED_UP,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
];
