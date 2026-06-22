import { OrderType, OrderStatus } from '../generated/prisma/client';
import { wasReceivedByCustomer } from './review-eligibility';

describe('wasReceivedByCustomer', () => {
  it('DELIVERY is reviewable only once DELIVERED (or COMPLETED)', () => {
    expect(wasReceivedByCustomer(OrderType.DELIVERY, OrderStatus.DELIVERED)).toBe(true);
    expect(wasReceivedByCustomer(OrderType.DELIVERY, OrderStatus.COMPLETED)).toBe(true);
    expect(wasReceivedByCustomer(OrderType.DELIVERY, OrderStatus.PICKED_UP)).toBe(false);
    expect(wasReceivedByCustomer(OrderType.DELIVERY, OrderStatus.READY)).toBe(false);
  });

  it('PICKUP / DINE_IN are reviewable once PICKED_UP (or COMPLETED)', () => {
    expect(wasReceivedByCustomer(OrderType.PICKUP, OrderStatus.PICKED_UP)).toBe(true);
    expect(wasReceivedByCustomer(OrderType.DINE_IN, OrderStatus.PICKED_UP)).toBe(true);
    expect(wasReceivedByCustomer(OrderType.PICKUP, OrderStatus.COMPLETED)).toBe(true);
    expect(wasReceivedByCustomer(OrderType.PICKUP, OrderStatus.READY)).toBe(false);
  });

  it('cancelled / refunded / pending are never reviewable', () => {
    expect(wasReceivedByCustomer(OrderType.DELIVERY, OrderStatus.CANCELLED)).toBe(false);
    expect(wasReceivedByCustomer(OrderType.PICKUP, OrderStatus.REFUNDED)).toBe(false);
    expect(wasReceivedByCustomer(OrderType.DELIVERY, OrderStatus.PENDING)).toBe(false);
  });
});
