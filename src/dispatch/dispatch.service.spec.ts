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
import { ShopperService } from '../shopper/shopper.service.js';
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
    posStock: { findFirst: vi.fn().mockResolvedValue(null) },
    customer: {
      findFirst: vi.fn().mockResolvedValue(null),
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

async function build(deps: { prisma: any; loyalty: any; coupon: any; shopper?: any }) {
  deps.prisma.customer ??= { findFirst: vi.fn().mockResolvedValue(null) };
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
      { provide: ShopperService, useValue: deps.shopper ?? { getVerifiedEmail: vi.fn().mockResolvedValue(null) } },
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
      quoteRedemption: vi.fn().mockResolvedValue({
        rewardId: 'rw_1',
        menuItemId: 'mi_free',
        menuItemName: 'Garlic Bread',
        menuItem: {},
        pointCost: 200,
      }),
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

describe('DispatchService.createOrder — whose customer row it is', () => {
  type Row = { id: string; email: string | null; phone: string | null; accountId: string | null };

  async function checkout(
    rows: Row[],
    opts: { accountId?: string; verifiedEmail?: string | null; clerkDown?: boolean; dto?: object } = {},
  ) {
    const tx = makeTx();
    const findFirst = ({ where }: any) =>
      Promise.resolve(rows.find((row) => row.accountId !== null && row.accountId === where.accountId) ?? null);
    tx.customer.findFirst.mockImplementation(findFirst);
    tx.customer.findUnique.mockImplementation(({ where }: any) => {
      const { email, phone } = where.organizationId_email ?? where.organizationId_phone;
      return Promise.resolve(rows.find((row) => (email ? row.email === email : row.phone === phone)) ?? null);
    });
    tx.customer.update.mockImplementation(({ where, data }: any) =>
      Promise.resolve({ ...rows.find((row) => row.id === where.id), ...data }),
    );
    tx.customer.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'new', ...data }));
    const loyalty = {
      quoteRedemption: vi.fn().mockResolvedValue({ rewardId: 'rw', menuItemId: 'm', menuItem: {}, pointCost: 1 }),
    };
    const coupon = {
      quote: vi.fn().mockResolvedValue({ coupon: { id: 'cp' }, discountInCents: 0, lineDiscountsInCents: [0] }),
      recordUsage: vi.fn(),
    };
    const getVerifiedEmail = opts.clerkDown
      ? vi.fn().mockRejectedValue(new Error('clerk down'))
      : vi.fn().mockResolvedValue(opts.verifiedEmail ?? null);
    const service = await build({
      prisma: {
        $transaction: vi.fn().mockImplementation((cb) => cb(tx)),
        customer: { findFirst: vi.fn().mockImplementation(findFirst) },
      },
      loyalty,
      coupon,
      shopper: { getVerifiedEmail },
    });
    await service.createOrder({ ...baseDto, ...opts.dto } as never, { accountId: opts.accountId });
    return { tx, loyalty, coupon, getVerifiedEmail, customerId: tx.order.create.mock.calls[0][0].data.customerId };
  }

  const guest: Row = { id: 'guest', email: 'jo@example.com', phone: null, accountId: null };
  const member: Row = { id: 'member', email: 'jo@example.com', phone: '5550000000', accountId: 'acct_victim' };

  it("does not link a guest's row to a shopper who only typed its email", async () => {
    const { tx, customerId } = await checkout([guest], { accountId: 'acct_1', verifiedEmail: 'me@example.com' });
    expect(tx.customer.update).not.toHaveBeenCalled();
    expect(customerId).toBe('new');
    expect(tx.customer.create.mock.calls[0][0].data).toMatchObject({ accountId: 'acct_1', email: 'me@example.com' });
  });

  it("does not link a row to a shopper who only typed its phone, or take that row's phone", async () => {
    const row = { ...guest, email: 'other@example.com', phone: baseDto.customerPhone };
    const { tx, customerId } = await checkout([row], { accountId: 'acct_1', verifiedEmail: 'me@example.com' });
    expect(customerId).toBe('new');
    expect(tx.customer.create.mock.calls[0][0].data.phone).toBeNull();
  });

  it("links a guest's row when the shopper's verified email matches it", async () => {
    const { tx, customerId } = await checkout([guest], { accountId: 'acct_1', verifiedEmail: 'jo@example.com' });
    expect(customerId).toBe('guest');
    expect(tx.customer.update.mock.calls[0][0].data.accountId).toBe('acct_1');
  });

  it("uses the shopper's own row even when they type another email, without asking Clerk", async () => {
    const own: Row = { id: 'own', email: 'me@example.com', phone: baseDto.customerPhone, accountId: 'acct_1' };
    const { tx, customerId, getVerifiedEmail } = await checkout([member, own], { accountId: 'acct_1' });
    expect(customerId).toBe('own');
    expect(tx.customer.update).not.toHaveBeenCalled();
    expect(getVerifiedEmail).not.toHaveBeenCalled();
  });

  it('never takes over a row that belongs to another account, even with a matching verified email', async () => {
    const { tx, customerId } = await checkout([member], { accountId: 'acct_1', verifiedEmail: 'jo@example.com' });
    expect(tx.customer.update).not.toHaveBeenCalled();
    expect(customerId).toBe('new');
    expect(tx.customer.create.mock.calls[0][0].data.email).toBeNull();
  });

  it.each([{ verifiedEmail: null }, { clerkDown: true }])(
    'still takes the order as a guest order when there is no verified email: %o',
    async (clerk) => {
      const { tx, customerId } = await checkout([guest], { accountId: 'acct_1', ...clerk });
      expect(customerId).toBe('guest');
      expect(tx.customer.update.mock.calls.every(([{ data }]: any) => !('accountId' in data))).toBe(true);
    },
  );

  it("attaches a guest's order to the member whose email they typed, but changes nothing on that row", async () => {
    const { tx, customerId } = await checkout([member]);
    expect(customerId).toBe('member');
    expect(tx.customer.update).not.toHaveBeenCalled();
  });

  it("never fills in a guest's typed email on a phone-only row", async () => {
    const row = { ...guest, email: null, phone: baseDto.customerPhone };
    const { tx, customerId } = await checkout([row]);
    expect(customerId).toBe('guest');
    expect(tx.customer.update).not.toHaveBeenCalled();
  });

  it('tells rewards and promos who is signed in', async () => {
    const dto = { loyaltyRewardId: 'rw', couponCode: 'X' };
    const asGuest = await checkout([member], { dto });
    expect(asGuest.loyalty.quoteRedemption.mock.calls[0][0].accountId).toBeUndefined();
    expect(asGuest.coupon.quote.mock.calls[0][0].accountId).toBeUndefined();
    const signedIn = await checkout([member], { dto, accountId: 'acct_victim' });
    expect(signedIn.loyalty.quoteRedemption.mock.calls[0][0]).toMatchObject({
      customerId: 'member',
      accountId: 'acct_victim',
    });
    expect(signedIn.coupon.quote.mock.calls[0][0].accountId).toBe('acct_victim');
  });
});

describe('DispatchService.createOrder — totals', () => {
  // The $25.50 example: 3 × $8.50 at 5% (AB).
  async function order(dto: object, quote?: { discountInCents: number }) {
    const tx = makeTx();
    tx.restaurant.findUniqueOrThrow.mockResolvedValue({ organizationId: 'org_1', province: 'AB', collectsTax: true });
    tx.menuItem.findMany.mockResolvedValue([{ id: 'm1', name: 'Pho', priceInCents: 850, modifierGroups: [] }]);
    const coupon = {
      quote: vi.fn().mockResolvedValue({ coupon: { id: 'cp_1' }, lineDiscountsInCents: [0], ...quote }),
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

describe('DispatchService — refunds for item changes', () => {
  async function setup(refundOrder = vi.fn()) {
    const item = { id: 'i1', orderId: 'o1', quantity: 3, unitPriceInCents: 500, totalInCents: 1500, modifiers: [] };
    const order = {
      id: 'o1',
      status: 'CONFIRMED',
      restaurant: { organizationId: 'org_1' },
      paymentMethod: 'ONLINE',
      paymentStatus: 'CAPTURED',
      stripePaymentIntentId: 'pi_1',
      subtotalInCents: 2000,
      taxInCents: 200,
      totalInCents: 2200,
      refundedInCents: 0,
    };
    const orderItem = { findUnique: vi.fn().mockResolvedValue(item), update: vi.fn(), delete: vi.fn() };
    const prisma = {
      order: { findUnique: vi.fn().mockResolvedValue(order), findUniqueOrThrow: vi.fn().mockResolvedValue(order) },
      orderItem,
    };
    const service = await build({ prisma, loyalty: {}, coupon: {} });
    (service as any).events = { record: vi.fn() };
    (service as any).payments = { refundOrder };
    return { orderItem, refundOrder, service };
  }
  const changes = [
    ['remove', 0, 1650, (s: DispatchService) => s.removeOrderItem('o1', 'i1', 'org_1', { reason: 'x' })],
    ['reduce', 2, 550, (s: DispatchService) => s.updateOrderItem('o1', 'i1', 'org_1', { quantity: 2, reason: 'x' })],
  ] as const;

  it.each(changes)('%s: names the change in the refund, and refunds first', async (_n, toQuantity, amount, run) => {
    const t = await setup();
    await run(t.service);
    expect(t.refundOrder).toHaveBeenCalledExactlyOnceWith(
      'o1',
      'org_1',
      expect.objectContaining({ amountInCents: amount, itemChange: { itemId: 'i1', fromQuantity: 3, toQuantity } }),
    );
    const write = toQuantity === 0 ? t.orderItem.delete : t.orderItem.update;
    expect(write).toHaveBeenCalledOnce();
    expect(t.refundOrder.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
  });

  it.each(changes)('%s: leaves the item alone when the refund fails', async (_n, _q, _a, run) => {
    const t = await setup(vi.fn().mockRejectedValue(new Error('stripe down')));
    await expect(run(t.service)).rejects.toThrow('stripe down');
    expect(t.orderItem.delete).not.toHaveBeenCalled();
    expect(t.orderItem.update).not.toHaveBeenCalled();
  });
});

describe('DispatchService.createOrder — checkout idempotency', () => {
  it('returns the existing order without creating a new one on a clientRequestId hit', async () => {
    const tx = makeTx();
    const prisma = {
      $transaction: vi.fn().mockImplementation((cb) => cb(tx)),
      order: { findUnique: vi.fn().mockResolvedValue({ id: 'o_existing' }) },
    };
    const service = await build({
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
    const service = await build({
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
    const service = await build({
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
    const service = await build({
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

describe('DispatchService.getTodayOrders — loyalty reward include', () => {
  it("selects the reward's menuItemId so the dashboard can tag the $0 line", async () => {
    const prisma = {
      restaurant: { findUniqueOrThrow: vi.fn().mockResolvedValue({ timezone: 'America/Toronto' }) },
      order: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const service = await build({
      prisma,
      loyalty: { quoteRedemption: vi.fn() },
      coupon: { quote: vi.fn(), recordUsage: vi.fn() },
    });

    await service.getTodayOrders('r1');

    const include = prisma.order.findMany.mock.calls[0][0].include;
    expect(include.loyaltyReward).toEqual({ select: { menuItemId: true } });
  });
});

const releaseUsage = vi.fn();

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
        { provide: CouponRedemptionService, useValue: { releaseUsage } },
        { provide: ShopperService, useValue: {} },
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
    expect(releaseUsage).toHaveBeenCalledWith('o1');
  });

  it.each([
    ['refunds a payment that lands while the order is being cancelled', vi.fn().mockResolvedValue({ id: 'o1' })],
    ['still cancels when that refund fails', vi.fn().mockRejectedValue(new Error('stripe down'))],
  ])('%s', async (_name, refundOrder) => {
    const unpaid = {
      id: 'o1',
      status: 'PENDING',
      restaurant: { organizationId: 'org_1' },
      paymentMethod: 'ONLINE',
      paymentStatus: 'PENDING',
      stripePaymentIntentId: 'pi_1',
      courierExternalId: null,
    };
    const cancelled = { ...unpaid, status: 'CANCELLED', paymentStatus: 'CAPTURED' };
    const email = { sendOrderCancelled: vi.fn() };
    const service = await buildCancel({
      prisma: {
        order: { findUnique: vi.fn().mockResolvedValue(unpaid), update: vi.fn().mockResolvedValue(cancelled) },
      },
      loyalty: { reverseOrderEarn: vi.fn(), reverseRedemption: vi.fn() },
      payments: { refundOrder },
      email,
      realtime: { emitOrderCancelledById: vi.fn() },
      events: { record: vi.fn() },
    });

    await service.cancelOrder('o1', 'org_1', { reason: 'test', refundMode: 'none', operatorId: 'op_1' });

    // No operatorId: the payment webhook may send the same refund, and Stripe needs them identical.
    expect(refundOrder).toHaveBeenCalledExactlyOnceWith('o1', 'org_1', { reason: 'test' });
    expect(email.sendOrderCancelled).toHaveBeenCalledWith('o1');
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
        { provide: CouponRedemptionService, useValue: { releaseUsage } },
        { provide: ShopperService, useValue: {} },
        { provide: EmailService, useValue: email },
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
    const realtime = { emitOrderCancelledById: vi.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: prisma },
        { provide: LoyaltyService, useValue: loyalty },
        { provide: CouponRedemptionService, useValue: { releaseUsage } },
        { provide: ShopperService, useValue: {} },
        { provide: EmailService, useValue: email },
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
  });
});

describe('DispatchService — POS orders', () => {
  async function create(dto: object, posEnabled = true, applyRedemptionInTx = vi.fn()) {
    const tx = makeTx();
    tx.restaurant.findUniqueOrThrow.mockResolvedValue({
      organizationId: 'org_1',
      province: 'AB',
      collectsTax: true,
      posEnabled,
    });
    const quoteRedemption = vi.fn().mockResolvedValue({
      rewardId: 'rw_1',
      menuItemId: 'mi_free',
      menuItemName: 'Bread',
      menuItem: {},
      pointCost: 200,
    });
    const service = await build({
      prisma: { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) },
      loyalty: { quoteRedemption, applyRedemptionInTx },
      coupon: {},
    });
    const run = service.createOrder({ ...baseDto, paymentMethod: 'IN_STORE', ...dto } as never);
    return { run, tx, applyRedemptionInTx };
  }

  it('queues the order for the POS in the same write that creates it', async () => {
    const { run, tx } = await create({});
    await run;
    const { acceptBy, posPendingVersion } = tx.order.create.mock.calls[0][0].data;
    expect(posPendingVersion).toBe(1);
    expect(Math.abs(acceptBy.getTime() - Date.now() - 10 * 60_000)).toBeLessThan(5_000);
  });

  it('does not queue orders for a restaurant without a POS, or paid online', async () => {
    for (const { run, tx } of [await create({}, false), await create({ paymentMethod: 'ONLINE' })]) {
      await run;
      expect(tx.order.create.mock.calls[0][0].data).not.toHaveProperty('posPendingVersion');
    }
  });

  it('takes reward points in the same transaction, and fails the order if that fails', async () => {
    const { run, tx, applyRedemptionInTx } = await create({ loyaltyRewardId: 'rw_1' });
    await run;
    const params = { customerId: 'c1', rewardId: 'rw_1', orderId: 'o1', pointCost: 200 };
    expect(applyRedemptionInTx).toHaveBeenCalledExactlyOnceWith(tx, params);
    const failed = await create({ loyaltyRewardId: 'rw_1' }, true, vi.fn().mockRejectedValue(new Error('db down')));
    await expect(failed.run).rejects.toThrow('db down');
  });

  it('refuses to mark an order ready or picked up from the dashboard', async () => {
    const order = { id: 'o1', type: 'PICKUP', acceptBy: new Date(), restaurant: { organizationId: 'org_1' } };
    const prisma = { order: { findUnique: vi.fn(), update: vi.fn() } };
    const service = await build({ prisma, loyalty: {}, coupon: {} });
    prisma.order.findUnique.mockResolvedValue({ ...order, status: 'PENDING' });
    await expect(service.markOrderReady('o1', 'org_1')).rejects.toThrow("restaurant's POS");
    prisma.order.findUnique.mockResolvedValue({ ...order, status: 'READY' });
    await expect(service.markOrderPickedUp('o1', 'org_1')).rejects.toThrow("restaurant's POS");
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  it('cancels every expired order, even if one of them fails', async () => {
    const prisma = {
      order: {
        findMany: vi.fn().mockResolvedValue([{ id: 'o1' }, { id: 'o2' }]),
        findUnique: vi.fn().mockResolvedValue({ status: 'PENDING', restaurant: { organizationId: 'org_1' } }),
      },
    };
    const service = await build({ prisma, loyalty: {}, coupon: {} });
    const cancel = vi
      .spyOn(service, 'cancelOrder')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({} as never);
    await service.cancelExpiredPosOrders();
    expect(prisma.order.findMany.mock.calls[0][0].where).toEqual({
      status: 'PENDING',
      acceptBy: { lte: expect.any(Date) },
    });
    expect(cancel).toHaveBeenLastCalledWith('o2', 'org_1', expect.objectContaining({ onlyIfStatus: 'PENDING' }));
  });
});
