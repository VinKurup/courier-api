import { Test } from '@nestjs/testing';
import { DispatchService } from './dispatch.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { CouponRedemptionService } from '../coupons/coupon-redemption.service.js';
import { EmailService } from '../notifications/email.service.js';
import { SmsService } from '../notifications/sms.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { OrderEventsService } from '../order-events/order-events.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { DoorDashService } from '../doordash/doordash.service.js';
import { UberDirectService } from '../uber-direct/uber-direct.service.js';
import { DISPATCH_QUEUE } from '../queues/queues.module.js';
import { getQueueToken } from '@nestjs/bullmq';

function makeTx() {
  return {
    restaurant: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({ organizationId: 'org_1', province: 'ON', collectsTax: false }),
    },
    menuItem: {
      findMany: vi.fn().mockResolvedValue([{ id: 'm1', name: 'Pho', priceInCents: 1500, modifierGroups: [] }]),
    },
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

function makeSmsMock() {
  return { sendOrderReady: vi.fn(), sendOrderCancelled: vi.fn() };
}

async function build(deps: { prisma: any; loyalty: any; coupon: any; sms?: any }) {
  const noop = () => ({});
  const sms = deps.sms ?? makeSmsMock();
  const moduleRef = await Test.createTestingModule({
    providers: [
      DispatchService,
      { provide: PrismaService, useValue: deps.prisma },
      { provide: LoyaltyService, useValue: deps.loyalty },
      { provide: CouponRedemptionService, useValue: deps.coupon },
      { provide: EmailService, useValue: noop() },
      { provide: SmsService, useValue: sms },
      { provide: RealtimeService, useValue: noop() },
      { provide: OrderEventsService, useValue: noop() },
      { provide: PaymentsService, useValue: noop() },
      { provide: DoorDashService, useValue: noop() },
      { provide: UberDirectService, useValue: noop() },
      { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
    ],
  }).compile();
  return { service: moduleRef.get(DispatchService), sms };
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
      quoteRedemption: vi
        .fn()
        .mockResolvedValue({ rewardId: 'rw_1', menuItemId: 'mi_free', menuItemName: 'Garlic Bread', pointCost: 200 }),
    };
    const { service } = await build({ prisma, loyalty, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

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
    const { service } = await build({ prisma, loyalty, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder(baseDto, { accountId: 'acct_1' });

    expect(loyalty.quoteRedemption).not.toHaveBeenCalled();
    expect(tx.order.create.mock.calls[0][0].data.loyaltyRewardId).toBeNull();
  });
});

describe('DispatchService.createOrder — totals', () => {
  // The $25.50 example: 3 × $8.50 at 5% (AB).
  async function order(dto: object, quote?: { discountInCents: number }) {
    const tx = makeTx();
    tx.restaurant.findUniqueOrThrow.mockResolvedValue({ organizationId: 'org_1', province: 'AB', collectsTax: true });
    tx.menuItem.findMany.mockResolvedValue([{ id: 'm1', name: 'Pho', priceInCents: 850, modifierGroups: [] }]);
    const coupon = {
      quote: vi.fn().mockResolvedValue({ coupon: { id: 'cp_1' }, ...quote }),
      recordUsage: vi.fn(),
    };
    const service = await build({
      prisma: { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) },
      loyalty: {},
      coupon,
    });
    const items = [{ menuItemId: 'm1', name: 'Pho', quantity: 3, unitPriceInCents: 850 }];
    const run = service.createOrder({ ...baseDto, items, subtotalInCents: 2550, ...dto });
    return { run, tx };
  }

  it('taxes the full subtotal when there is no discount', async () => {
    const { run } = await order({});
    expect(await run).toMatchObject({ taxInCents: 128, totalInCents: 2678 });
  });

  it('takes the discount off before tax', async () => {
    const { run } = await order({ couponCode: 'TEN' }, { discountInCents: 255 });
    expect(await run).toMatchObject({ discountInCents: 255, taxInCents: 115, totalInCents: 2410 });
  });

  it('ignores a client-sent discount without a coupon', async () => {
    const { run } = await order({ discountInCents: 2000 });
    expect(await run).toMatchObject({ discountInCents: 0, totalInCents: 2678 });
  });

  it('rejects a subtotal that does not match the menu', async () => {
    const { run, tx } = await order({ subtotalInCents: 3 });
    await expect(run).rejects.toThrow('Menu prices have changed');
    expect(tx.order.create).not.toHaveBeenCalled();
  });
});

describe('DispatchService.updateOrderItem — extras', () => {
  it('scales extras with the quantity', async () => {
    const prisma = {
      order: {
        findUnique: vi.fn().mockResolvedValue({ id: 'o1', status: 'PENDING', restaurant: { organizationId: 'org_1' } }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'o1' }),
      },
      orderItem: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'i1',
          orderId: 'o1',
          quantity: 3,
          unitPriceInCents: 1000,
          totalInCents: 3300,
          modifiers: [{ priceInCents: 100, quantity: 1 }],
        }),
        update: vi.fn(),
      },
    };
    const service = await build({ prisma, loyalty: {}, coupon: {} });
    (service as any).events = { record: vi.fn() };

    await service.updateOrderItem('o1', 'i1', 'org_1', { quantity: 2, reason: 'x' });

    expect(prisma.orderItem.update.mock.calls[0][0].data).toEqual({ quantity: 2, totalInCents: 2200 });
  });
});

describe('DispatchService.createOrder — checkout idempotency', () => {
  it('returns the existing order without creating a new one on a clientRequestId hit', async () => {
    const tx = makeTx();
    const prisma = {
      $transaction: vi.fn().mockImplementation((cb) => cb(tx)),
      order: { findUnique: vi.fn().mockResolvedValue({ id: 'o_existing' }) },
    };
    const { service } = await build({
      prisma,
      loyalty: { quoteRedemption: vi.fn() },
      coupon: { quote: vi.fn(), recordUsage: vi.fn() },
    });

    const result = await service.createOrder(
      { ...baseDto, clientRequestId: '11111111-1111-1111-1111-111111111111' },
      { accountId: 'acct_1' },
    );

    expect(result).toEqual({ id: 'o_existing' });
    // Deduped return must be shape-identical to a fresh create (same relations).
    expect(prisma.order.findUnique).toHaveBeenCalledWith({
      where: { clientRequestId: '11111111-1111-1111-1111-111111111111' },
      include: { items: { include: { modifiers: true } } },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('resolves a concurrent duplicate (P2002) to the existing order', async () => {
    const tx = makeTx();
    const { Prisma } = await import('../generated/prisma/client.js');
    const prisma = {
      $transaction: vi
        .fn()
        .mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' })),
      order: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'o_winner' }) },
    };
    const { service } = await build({
      prisma,
      loyalty: { quoteRedemption: vi.fn() },
      coupon: { quote: vi.fn(), recordUsage: vi.fn() },
    });

    const result = await service.createOrder(
      { ...baseDto, clientRequestId: '22222222-2222-2222-2222-222222222222' },
      { accountId: 'acct_1' },
    );

    expect(result).toEqual({ id: 'o_winner' });
  });

  it('creates normally and stamps clientRequestId when none pre-exists', async () => {
    const tx = makeTx();
    const prisma = {
      $transaction: vi.fn().mockImplementation((cb) => cb(tx)),
      order: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    const { service } = await build({
      prisma,
      loyalty: { quoteRedemption: vi.fn() },
      coupon: { quote: vi.fn(), recordUsage: vi.fn() },
    });

    await service.createOrder(
      { ...baseDto, clientRequestId: '33333333-3333-3333-3333-333333333333' },
      { accountId: 'acct_1' },
    );

    expect(tx.order.create.mock.calls[0][0].data.clientRequestId).toBe('33333333-3333-3333-3333-333333333333');
  });

  it('rethrows a non-P2002 transaction error instead of swallowing it', async () => {
    const tx = makeTx();
    const prisma = {
      $transaction: vi.fn().mockRejectedValue(new Error('db exploded')),
      order: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    const { service } = await build({
      prisma,
      loyalty: { quoteRedemption: vi.fn() },
      coupon: { quote: vi.fn(), recordUsage: vi.fn() },
    });

    await expect(
      service.createOrder(
        { ...baseDto, clientRequestId: '44444444-4444-4444-4444-444444444444' },
        { accountId: 'acct_1' },
      ),
    ).rejects.toThrow('db exploded');
  });
});

describe('DispatchService.createOrder — SMS opt-in consent', () => {
  it('stamps smsOptIn + smsOptInSource on new customer when smsOptIn is true', async () => {
    const tx = makeTx();
    const prisma = { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) };
    const { service } = await build({ prisma, loyalty: { quoteRedemption: vi.fn() }, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder({ ...baseDto, smsOptIn: true }, { accountId: 'acct_1' });

    const createData = tx.customer.create.mock.calls[0][0].data;
    expect(createData.smsOptIn).toBe(true);
    expect(createData.smsOptInAt).toBeInstanceOf(Date);
    expect(createData.smsOptInSource).toBe('checkout');
  });

  it('does not set smsOptIn on new customer when smsOptIn is false or omitted', async () => {
    const tx = makeTx();
    const prisma = { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) };
    const { service } = await build({ prisma, loyalty: { quoteRedemption: vi.fn() }, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder({ ...baseDto, smsOptIn: false }, { accountId: 'acct_1' });

    const createData = tx.customer.create.mock.calls[0][0].data;
    expect(createData.smsOptIn).toBeUndefined();
  });

  it('does not re-stamp smsOptIn fields when existing customer already has smsOptIn: true', async () => {
    const tx = makeTx();
    // Override findUnique to return an existing customer who already opted in
    tx.customer.findUnique.mockResolvedValue({
      id: 'c_existing',
      accountId: 'acct_1',
      email: 'jo@example.com',
      phone: '5551234567',
      marketingOptIn: false,
      smsOptIn: true,
      smsOptInAt: new Date('2025-01-01'),
      smsOptInSource: 'checkout',
    });
    // update returns a customer shape so the rest of createOrder can proceed
    tx.customer.update.mockResolvedValue({ id: 'c_existing', accountId: 'acct_1' });
    const prisma = { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) };
    const { service } = await build({ prisma, loyalty: { quoteRedemption: vi.fn() }, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder({ ...baseDto, smsOptIn: true }, { accountId: 'acct_1' });

    // update may be called for other fields (e.g. accountId backfill), but must
    // NOT include smsOptIn/smsOptInAt/smsOptInSource — the !existing.smsOptIn
    // guard must block re-stamping the original consent timestamp.
    if (tx.customer.update.mock.calls.length > 0) {
      const updateData = tx.customer.update.mock.calls[0][0].data;
      expect(updateData.smsOptIn).toBeUndefined();
      expect(updateData.smsOptInAt).toBeUndefined();
      expect(updateData.smsOptInSource).toBeUndefined();
    }
    // customer.create must not be called for an existing customer
    expect(tx.customer.create).not.toHaveBeenCalled();
  });
});

describe('DispatchService.getTodayOrders — loyalty reward include', () => {
  it("selects the reward's menuItemId so the dashboard can tag the $0 line", async () => {
    const prisma = {
      restaurant: { findUniqueOrThrow: vi.fn().mockResolvedValue({ timezone: 'America/Toronto' }) },
      order: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const { service } = await build({
      prisma,
      loyalty: { quoteRedemption: vi.fn() },
      coupon: { quote: vi.fn(), recordUsage: vi.fn() },
    });

    await service.getTodayOrders('r1');

    const include = prisma.order.findMany.mock.calls[0][0].include;
    expect(include.loyaltyReward).toEqual({ select: { menuItemId: true } });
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
    sms?: any;
  }) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: deps.prisma },
        { provide: LoyaltyService, useValue: deps.loyalty },
        { provide: CouponRedemptionService, useValue: {} },
        { provide: EmailService, useValue: deps.email },
        { provide: SmsService, useValue: deps.sms ?? makeSmsMock() },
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

describe('DispatchService.markOrderPickedUp — review email', () => {
  it('flips status to PICKED_UP and fires the pickup review email', async () => {
    const prisma = {
      order: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: 'o1', status: 'READY', type: 'PICKUP', restaurant: { organizationId: 'org_1' } }),
        update: vi.fn().mockResolvedValue({ id: 'o1', status: 'PICKED_UP' }),
      },
    };
    const email = { sendOrderPickedUp: vi.fn().mockResolvedValue(undefined) };
    const realtime = { emitOrderStatusById: vi.fn().mockResolvedValue(undefined) };
    const events = { record: vi.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: prisma },
        { provide: LoyaltyService, useValue: {} },
        { provide: CouponRedemptionService, useValue: {} },
        { provide: EmailService, useValue: email },
        { provide: SmsService, useValue: makeSmsMock() },
        { provide: RealtimeService, useValue: realtime },
        { provide: OrderEventsService, useValue: events },
        { provide: PaymentsService, useValue: {} },
        { provide: DoorDashService, useValue: {} },
        { provide: UberDirectService, useValue: {} },
        { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
      ],
    }).compile();
    const service = moduleRef.get(DispatchService);

    await service.markOrderPickedUp('o1', 'org_1', 'op_1');

    expect(prisma.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'o1' }, data: expect.objectContaining({ status: 'PICKED_UP' }) }),
    );
    expect(email.sendOrderPickedUp).toHaveBeenCalledWith('o1');
  });
});

describe('DispatchService.createCourierDelivery — 4xx auto-cancel loyalty reversal', () => {
  const courierOrder = {
    id: 'o1',
    type: 'DELIVERY',
    courierExternalId: null,
    deliveryAddress: '123 Main St, Toronto ON',
    customerPhone: '5551234567',
    customerName: 'Jo Shopper',
    deliveryNotes: null,
    subtotalInCents: 1500,
    tipInCents: 0,
    restaurant: {
      id: 'r1',
      name: "Jo's Diner",
      phone: '5559876543',
      addressLine1: '1 King St',
      addressLine2: null,
      city: 'Toronto',
      province: 'ON',
      postalCode: 'M5H 1A1',
      country: 'CA',
    },
    items: [],
  };

  it('calls reverseOrderEarn and reverseRedemption when courier rejects with 4xx', async () => {
    const doorDash = {
      createDelivery: vi.fn().mockRejectedValue(Object.assign(new Error('out of range'), { status: 422 })),
    };
    const prisma = {
      order: {
        findUnique: vi.fn().mockResolvedValue(courierOrder),
        update: vi.fn().mockResolvedValue({ id: 'o1' }),
      },
    };
    const loyalty = {
      reverseOrderEarn: vi.fn().mockResolvedValue(undefined),
      reverseRedemption: vi.fn().mockResolvedValue(undefined),
    };
    const email = { sendOrderCancelled: vi.fn().mockResolvedValue(undefined) };
    const sms = makeSmsMock();
    const realtime = { emitOrderCancelledById: vi.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: prisma },
        { provide: LoyaltyService, useValue: loyalty },
        { provide: CouponRedemptionService, useValue: {} },
        { provide: EmailService, useValue: email },
        { provide: SmsService, useValue: sms },
        { provide: RealtimeService, useValue: realtime },
        { provide: OrderEventsService, useValue: { record: vi.fn() } },
        { provide: PaymentsService, useValue: {} },
        { provide: DoorDashService, useValue: doorDash },
        { provide: UberDirectService, useValue: {} },
        { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
      ],
    }).compile();
    const service = moduleRef.get(DispatchService);

    await service.createCourierDelivery('o1');

    expect(prisma.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }),
    );
    expect(loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
    expect(email.sendOrderCancelled).toHaveBeenCalledWith('o1');
    expect(sms.sendOrderCancelled).toHaveBeenCalledWith('o1');
  });
});

describe('DispatchService.markOrderReady — SMS', () => {
  it('calls sms.sendOrderReady on a PICKUP order', async () => {
    const prisma = {
      order: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: 'o1', status: 'CONFIRMED', type: 'PICKUP', restaurant: { organizationId: 'org_1' } }),
        update: vi.fn().mockResolvedValue({ id: 'o1', status: 'READY' }),
      },
      customer: { update: vi.fn() },
    };
    const sms = makeSmsMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: prisma },
        { provide: LoyaltyService, useValue: { creditOrderEarn: vi.fn() } },
        { provide: CouponRedemptionService, useValue: {} },
        { provide: EmailService, useValue: { sendOrderReady: vi.fn() } },
        { provide: SmsService, useValue: sms },
        { provide: RealtimeService, useValue: { emitOrderStatusById: vi.fn() } },
        { provide: OrderEventsService, useValue: { record: vi.fn() } },
        { provide: PaymentsService, useValue: {} },
        { provide: DoorDashService, useValue: {} },
        { provide: UberDirectService, useValue: {} },
        { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
      ],
    }).compile();
    const service = moduleRef.get(DispatchService);

    await service.markOrderReady('o1', 'org_1');

    expect(sms.sendOrderReady).toHaveBeenCalledWith('o1');
  });
});

describe('DispatchService.cancelOrder — SMS', () => {
  it('calls sms.sendOrderCancelled when cancelling an order', async () => {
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
    const sms = makeSmsMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: prisma },
        { provide: LoyaltyService, useValue: { reverseOrderEarn: vi.fn(), reverseRedemption: vi.fn() } },
        { provide: CouponRedemptionService, useValue: {} },
        { provide: EmailService, useValue: { sendOrderCancelled: vi.fn() } },
        { provide: SmsService, useValue: sms },
        { provide: RealtimeService, useValue: { emitOrderCancelledById: vi.fn() } },
        { provide: OrderEventsService, useValue: { record: vi.fn() } },
        { provide: PaymentsService, useValue: { refundOrder: vi.fn() } },
        { provide: DoorDashService, useValue: {} },
        { provide: UberDirectService, useValue: {} },
        { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
      ],
    }).compile();
    const service = moduleRef.get(DispatchService);

    await service.cancelOrder('o1', 'org_1', { reason: 'test', refundMode: 'none' });

    expect(sms.sendOrderCancelled).toHaveBeenCalledWith('o1');
  });
});
