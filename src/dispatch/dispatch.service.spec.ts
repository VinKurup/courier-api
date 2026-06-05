import { Test } from '@nestjs/testing';
import { DispatchService } from './dispatch.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { CouponRedemptionService } from '../coupons/coupon-redemption.service.js';
import { EmailService } from '../notifications/email.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { OrderEventsService } from '../order-events/order-events.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { DoorDashService } from '../doordash/doordash.service.js';
import { UberDirectService } from '../uber-direct/uber-direct.service.js';
import { DISPATCH_QUEUE } from '../queues/queues.module.js';
import { getQueueToken } from '@nestjs/bullmq';

function makeTx() {
  return {
    restaurant: { findUniqueOrThrow: vi.fn().mockResolvedValue({ organizationId: 'org_1', province: 'ON', collectsTax: false }) },
    customer: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: 'c1', accountId: 'acct_1' }),
      update: vi.fn(),
    },
    order: {
      findFirst: vi.fn().mockResolvedValue({ orderNumber: 7 }),
      create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'o1', ...data })),
    },
  };
}

async function build(deps: { prisma: any; loyalty: any; coupon: any }) {
  const noop = () => ({});
  const moduleRef = await Test.createTestingModule({
    providers: [
      DispatchService,
      { provide: PrismaService, useValue: deps.prisma },
      { provide: LoyaltyService, useValue: deps.loyalty },
      { provide: CouponRedemptionService, useValue: deps.coupon },
      { provide: EmailService, useValue: noop() },
      { provide: RealtimeService, useValue: noop() },
      { provide: OrderEventsService, useValue: noop() },
      { provide: PaymentsService, useValue: noop() },
      { provide: DoorDashService, useValue: noop() },
      { provide: UberDirectService, useValue: noop() },
      { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
    ],
  }).compile();
  return moduleRef.get(DispatchService);
}

const baseDto = {
  restaurantId: 'r1',
  customerName: 'Jo Shopper',
  customerEmail: 'jo@example.com',
  customerPhone: '5551234567',
  items: [{ menuItemId: 'm1', name: 'Pho', quantity: 1, unitPriceInCents: 1500 }],
  subtotalInCents: 1500,
  taxInCents: 0,
  totalInCents: 1500,
};

describe('DispatchService.createOrder — loyalty redemption', () => {
  it('adds a $0 reward line and stamps the order when redeeming', async () => {
    const tx = makeTx();
    const prisma = { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) };
    const loyalty = {
      quoteRedemption: vi.fn().mockResolvedValue({ rewardId: 'rw_1', menuItemId: 'mi_free', menuItemName: 'Garlic Bread', pointCost: 200 }),
    };
    const service = await build({ prisma, loyalty, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder({ ...baseDto, loyaltyRewardId: 'rw_1' }, { accountId: 'acct_1' });

    expect(loyalty.quoteRedemption).toHaveBeenCalledWith(
      expect.objectContaining({ rewardId: 'rw_1', subtotalInCents: 1500, customerId: 'c1' }),
      tx,
    );
    const created = tx.order.create.mock.calls[0][0].data;
    expect(created.loyaltyRewardId).toBe('rw_1');
    expect(created.loyaltyPointsSpent).toBe(200);
    const lines = created.items.create;
    const freeLine = lines.find((l: any) => l.menuItemId === 'mi_free');
    expect(freeLine).toMatchObject({ name: 'Garlic Bread', quantity: 1, unitPriceInCents: 0, totalInCents: 0 });
  });

  it('does not call quoteRedemption when no reward is supplied', async () => {
    const tx = makeTx();
    const prisma = { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) };
    const loyalty = { quoteRedemption: vi.fn() };
    const service = await build({ prisma, loyalty, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder(baseDto, { accountId: 'acct_1' });

    expect(loyalty.quoteRedemption).not.toHaveBeenCalled();
    expect(tx.order.create.mock.calls[0][0].data.loyaltyRewardId).toBeNull();
  });
});

describe('DispatchService.cancelOrder — loyalty reversal', () => {
  async function buildCancel(deps: {
    prisma: any;
    loyalty: any;
    payments: any;
    email: any;
    realtime: any;
    events: any;
  }) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: deps.prisma },
        { provide: LoyaltyService, useValue: deps.loyalty },
        { provide: CouponRedemptionService, useValue: {} },
        { provide: EmailService, useValue: deps.email },
        { provide: RealtimeService, useValue: deps.realtime },
        { provide: OrderEventsService, useValue: deps.events },
        { provide: PaymentsService, useValue: deps.payments },
        { provide: DoorDashService, useValue: {} },
        { provide: UberDirectService, useValue: {} },
        { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
      ],
    }).compile();
    return moduleRef.get(DispatchService);
  }

  it('reverses loyalty earn and redemption even when refundMode is none', async () => {
    const cancelledOrder = {
      id: 'o1',
      status: 'CONFIRMED',
      restaurant: { organizationId: 'org_1' },
      paymentMethod: 'ONLINE',
      paymentStatus: 'CAPTURED',
      stripePaymentIntentId: 'pi_1',
      totalInCents: 1500,
      refundedInCents: 0,
      courierExternalId: null,
    };

    const prisma = {
      order: {
        findUnique: vi.fn().mockResolvedValue(cancelledOrder),
        update: vi.fn().mockResolvedValue({ id: 'o1', status: 'CANCELLED' }),
      },
    };
    const loyalty = {
      reverseOrderEarn: vi.fn().mockResolvedValue(undefined),
      reverseRedemption: vi.fn().mockResolvedValue(undefined),
    };
    const payments = { refundOrder: vi.fn() };
    const email = { sendOrderCancelled: vi.fn().mockResolvedValue(undefined) };
    const realtime = { emitOrderCancelledById: vi.fn().mockResolvedValue(undefined) };
    const events = { record: vi.fn().mockResolvedValue(undefined) };

    const service = await buildCancel({ prisma, loyalty, payments, email, realtime, events });

    await service.cancelOrder('o1', 'org_1', { reason: 'test', refundMode: 'none' });

    expect(payments.refundOrder).not.toHaveBeenCalled();
    expect(loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });
});
