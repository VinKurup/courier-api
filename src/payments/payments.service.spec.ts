import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Stripe from 'stripe';
import { PaymentsService } from './payments.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DispatchService } from '../dispatch/dispatch.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { OrderEventsService } from '../order-events/order-events.service.js';
import { RestaurantAvailabilityService } from 'src/restaurants/restaurant-availability.service';
import { RealtimeService } from '../realtime/realtime.service.js';
import { STRIPE_CLIENT } from '../stripe/stripe.module.js';

function makeDeps() {
  const prisma = {
    order: {
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      findFirst: vi.fn(),
    },
  };
  const dispatch = { dispatchOrder: vi.fn().mockResolvedValue(undefined) };
  const loyalty = {
    reverseOrderEarn: vi.fn().mockResolvedValue(undefined),
    reverseRedemption: vi.fn().mockResolvedValue(undefined),
    applyRedemption: vi.fn().mockResolvedValue(undefined),
  };
  const events = { record: vi.fn().mockResolvedValue(undefined) };
  const realtime = { emitOrderStatusById: vi.fn().mockResolvedValue(undefined) };
  const stripe = {};
  return { prisma, dispatch, loyalty, events, realtime, stripe };
}

async function build(deps: ReturnType<typeof makeDeps>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      PaymentsService,
      { provide: PrismaService, useValue: deps.prisma },
      { provide: DispatchService, useValue: deps.dispatch },
      { provide: LoyaltyService, useValue: deps.loyalty },
      { provide: OrderEventsService, useValue: deps.events },
      { provide: RealtimeService, useValue: deps.realtime },
      { provide: RestaurantAvailabilityService, useValue: { isOpenAt: vi.fn() } },
      { provide: STRIPE_CLIENT, useValue: deps.stripe },
    ],
  }).compile();
  return moduleRef.get(PaymentsService);
}

// Reach the private handler through the public webhook entrypoint.
function succeededEvent(orderId: string | undefined) {
  return { type: 'payment_intent.succeeded', data: { object: { id: 'pi_1', metadata: { orderId } } } } as never;
}

describe('PaymentsService — checkout opening hours', () => {
  async function checkout(isOpen: boolean) {
    const createOrder = vi.fn().mockResolvedValue({ id: 'o1', totalInCents: 100, discountInCents: 0 });
    const moduleRef = await Test.createTestingModule({
      providers: [
        PaymentsService,
        {
          provide: PrismaService,
          useValue: {
            restaurant: {
              findUnique: vi
                .fn()
                .mockResolvedValue({ id: 'r1', acceptedPaymentMethods: ['IN_STORE'], organization: {} }),
            },
          },
        },
        { provide: DispatchService, useValue: { createOrder, dispatchOrder: vi.fn() } },
        { provide: LoyaltyService, useValue: {} },
        { provide: OrderEventsService, useValue: {} },
        { provide: RealtimeService, useValue: {} },
        { provide: RestaurantAvailabilityService, useValue: { isOpenAt: vi.fn().mockResolvedValue({ isOpen }) } },
        { provide: STRIPE_CLIENT, useValue: {} },
      ],
    }).compile();
    const run = moduleRef.get(PaymentsService).checkout({ restaurantId: 'r1', paymentMethod: 'IN_STORE' } as never);
    return { run, createOrder };
  }

  it('rejects an ASAP order while closed', async () => {
    const { run, createOrder } = await checkout(false);
    await expect(run).rejects.toThrow("We're closed right now");
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('accepts an ASAP order while open', async () => {
    const { run } = await checkout(true);
    await expect(run).resolves.toMatchObject({ orderId: 'o1' });
  });
});

describe('PaymentsService — in-store reward redemption', () => {
  async function checkout(paymentMethod: string, order: object, applyRedemption = vi.fn()) {
    const dispatchOrder = vi.fn();
    const createOrder = vi.fn().mockResolvedValue({ id: 'o1', customerId: 'c1', totalInCents: 100, ...order });
    const restaurant = {
      id: 'r1',
      acceptedPaymentMethods: ['IN_STORE', 'ONLINE'],
      organization: { stripeConnectAccountId: 'acct' },
    };
    const service = await build({
      ...makeDeps(),
      prisma: { restaurant: { findUnique: vi.fn().mockResolvedValue(restaurant) }, order: { update: vi.fn() } },
      dispatch: { createOrder, dispatchOrder },
      loyalty: { applyRedemption },
      stripe: { paymentIntents: { create: vi.fn().mockResolvedValue({ id: 'pi_1', client_secret: 's' }) } },
    } as never);
    (service as any).restaurantAvailability.isOpenAt.mockResolvedValue({ isOpen: true });
    return { run: service.checkout({ restaurantId: 'r1', paymentMethod } as never), applyRedemption, dispatchOrder };
  }
  const reward = { loyaltyRewardId: 'rw_1', loyaltyPointsSpent: 200 };

  it('debits the points at checkout', async () => {
    const { run, applyRedemption, dispatchOrder } = await checkout('IN_STORE', reward);
    await run;
    expect(applyRedemption).toHaveBeenCalledWith({ customerId: 'c1', rewardId: 'rw_1', orderId: 'o1', pointCost: 200 });
    expect(dispatchOrder).toHaveBeenCalledWith('o1');
  });

  it('leaves the points alone on a POS order, where createOrder took them', async () => {
    const { run, applyRedemption, dispatchOrder } = await checkout('IN_STORE', { ...reward, acceptBy: new Date() });
    await run;
    expect(applyRedemption).not.toHaveBeenCalled();
    expect(dispatchOrder).toHaveBeenCalledWith('o1');
  });

  it('does not dispatch when the debit fails', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('db down'));
    const { run, dispatchOrder } = await checkout('IN_STORE', reward, failing);
    await expect(run).rejects.toThrow('db down');
    expect(dispatchOrder).not.toHaveBeenCalled();
  });

  it('debits nothing without a reward, or before an online payment is captured', async () => {
    const noReward = await checkout('IN_STORE', { loyaltyRewardId: null, loyaltyPointsSpent: 0 });
    await noReward.run;
    expect(noReward.applyRedemption).not.toHaveBeenCalled();
    const online = await checkout('ONLINE', reward);
    await online.run;
    expect(online.applyRedemption).not.toHaveBeenCalled();
  });
});

// One order row that applies updates only when their `where` matches, like the database does.
function fakeOrder(fields: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: 'o1',
    status: 'PENDING',
    paymentStatus: 'PENDING',
    paymentMethod: 'ONLINE',
    stripePaymentIntentId: 'pi_1',
    totalInCents: 1500,
    refundedInCents: 0,
    paidAt: null,
    cancelledAt: null,
    customerId: 'c1',
    loyaltyRewardId: null,
    loyaltyPointsSpent: 0,
    refundReason: null,
    refundedBy: null,
    restaurant: { organizationId: 'org_1' },
    ...fields,
  };
  const matches = (where: Record<string, any>) =>
    Object.entries(where).every(([key, want]) => {
      if (want === null || typeof want !== 'object') return row[key] === want;
      if (want.in) return want.in.includes(row[key]);
      if (want.notIn) return !want.notIn.includes(row[key]);
      if (want.lt !== undefined) return (row[key] as number) < want.lt;
      throw new Error(`fakeOrder can't match ${JSON.stringify(want)}`);
    });
  const read = vi.fn(({ where }) => Promise.resolve(matches(where) ? { ...row } : null));
  return {
    row,
    findUnique: read,
    findFirst: read,
    update: vi.fn(({ data }) => Promise.resolve({ ...Object.assign(row, data) })),
    updateMany: vi.fn(({ where, data }) => {
      if (!matches(where)) return Promise.resolve({ count: 0 });
      Object.assign(row, data);
      return Promise.resolve({ count: 1 });
    }),
  };
}

// Like Stripe: a repeated key returns the first refund as it was then, and the charge keeps the running total.
function fakeRefunds() {
  const sent: { id: string; amount: number; metadata: Record<string, string> }[] = [];
  const byKey = new Map<string, object>();
  const total = () => sent.reduce((sum, r) => sum + r.amount, 0);
  return {
    sent,
    create: vi.fn((params, { idempotencyKey }) => {
      if (!byKey.has(idempotencyKey)) {
        const refund = { id: `re_${sent.length + 1}`, amount: params.amount, metadata: params.metadata };
        sent.push(refund);
        byKey.set(idempotencyKey, { ...refund, charge: { amount_refunded: total() } });
      }
      return Promise.resolve(byKey.get(idempotencyKey));
    }),
    list: vi.fn(() => Promise.resolve({ data: sent.map((r) => ({ ...r, charge: { amount_refunded: total() } })) })),
  };
}

async function buildWithOrder(fields: Record<string, unknown> = {}) {
  const deps = makeDeps();
  const order = fakeOrder(fields);
  deps.prisma.order = order as never;
  const stripe = fakeRefunds();
  (deps.stripe as any).refunds = stripe;
  const service = await build(deps);
  return { ...deps, service, row: order.row, refund: stripe.create, sent: stripe.sent };
}

const failedEvent = {
  type: 'payment_intent.payment_failed',
  data: { object: { id: 'pi_1', metadata: { orderId: 'o1' } } },
} as never;

describe('PaymentsService — payment webhooks', () => {
  const reward = { loyaltyRewardId: 'rw_1', loyaltyPointsSpent: 200 };

  it('marks the order paid, takes the reward points and dispatches it', async () => {
    const t = await buildWithOrder(reward);
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    expect(t.row.paymentStatus).toBe('CAPTURED');
    expect(t.row.paidAt).toBeInstanceOf(Date);
    expect(t.loyalty.applyRedemption).toHaveBeenCalledExactlyOnceWith({
      customerId: 'c1',
      rewardId: 'rw_1',
      orderId: 'o1',
      pointCost: 200,
    });
    expect(t.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });

  it('takes no points when the order has no reward', async () => {
    const t = await buildWithOrder();
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    expect(t.loyalty.applyRedemption).not.toHaveBeenCalled();
  });

  it('still dispatches when taking the points fails', async () => {
    const t = await buildWithOrder(reward);
    t.loyalty.applyRedemption.mockRejectedValue(new Error('loyalty db down'));
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    expect(t.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });

  it('finishes the job on a retry when the first try stopped after marking it paid', async () => {
    const t = await buildWithOrder(reward);
    t.dispatch.dispatchOrder.mockRejectedValueOnce(new Error('queue down'));
    await expect(t.service.handleWebhookEvent(succeededEvent('o1'))).rejects.toThrow('queue down');
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    expect(t.dispatch.dispatchOrder).toHaveBeenCalledTimes(2);
  });

  it('does not dispatch again once the restaurant has started on the order', async () => {
    const t = await buildWithOrder({ paymentStatus: 'CAPTURED', status: 'READY', paidAt: new Date() });
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    expect(t.dispatch.dispatchOrder).not.toHaveBeenCalled();
  });

  it('ignores a repeat for a refunded order, and an order that is gone', async () => {
    const t = await buildWithOrder({ paymentStatus: 'REFUNDED', status: 'REFUNDED' });
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    await t.service.handleWebhookEvent(succeededEvent('missing'));
    expect(t.row.paymentStatus).toBe('REFUNDED');
    expect(t.dispatch.dispatchOrder).not.toHaveBeenCalled();
  });

  it('marks an order paid when a second card works after a declined one', async () => {
    const t = await buildWithOrder();
    await t.service.handleWebhookEvent(failedEvent);
    expect(t.row.paymentStatus).toBe('FAILED');
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    expect(t.row.paymentStatus).toBe('CAPTURED');
    expect(t.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });

  it('keeps an order paid when the declined event arrives late', async () => {
    const t = await buildWithOrder();
    await t.service.handleWebhookEvent(succeededEvent('o1'));
    await t.service.handleWebhookEvent(failedEvent);
    expect(t.row.paymentStatus).toBe('CAPTURED');
  });

  describe('when the order was cancelled', () => {
    const cancelledBeforePaying = { ...reward, status: 'CANCELLED', cancelledAt: new Date(Date.now() - 60_000) };

    it('refunds a payment that came in afterwards, once, and keeps the order cancelled', async () => {
      const t = await buildWithOrder(cancelledBeforePaying);
      await t.service.handleWebhookEvent(succeededEvent('o1'));
      await t.service.handleWebhookEvent(succeededEvent('o1'));
      expect(t.refund).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ payment_intent: 'pi_1', amount: 1500, reverse_transfer: true }),
        { idempotencyKey: 'refund-o1-1500' },
      );
      expect(t.row).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedInCents: 1500 });
      expect(t.realtime.emitOrderStatusById).not.toHaveBeenCalled();
      expect(t.dispatch.dispatchOrder).not.toHaveBeenCalled();
      expect(t.loyalty.applyRedemption).not.toHaveBeenCalled();
    });

    it('refunds even if the two were saved so close together that the times are swapped', async () => {
      const t = await buildWithOrder({ status: 'CANCELLED', cancelledAt: new Date(Date.now() + 1000) });
      await t.service.handleWebhookEvent(succeededEvent('o1'));
      expect(t.refund).toHaveBeenCalledOnce();
    });

    it('tries the refund again on a retry when Stripe is down', async () => {
      const t = await buildWithOrder(cancelledBeforePaying);
      t.refund.mockRejectedValueOnce(new Error('stripe down'));
      await expect(t.service.handleWebhookEvent(succeededEvent('o1'))).rejects.toThrow('stripe down');
      await t.service.handleWebhookEvent(succeededEvent('o1'));
      expect(t.row.paymentStatus).toBe('REFUNDED');
    });

    it('never refunds a paid order that staff cancelled without a refund', async () => {
      const t = await buildWithOrder({
        status: 'CANCELLED',
        paymentStatus: 'CAPTURED',
        paidAt: new Date(Date.now() - 60_000),
        cancelledAt: new Date(),
      });
      await t.service.handleWebhookEvent(succeededEvent('o1'));
      expect(t.refund).not.toHaveBeenCalled();
      expect(t.dispatch.dispatchOrder).not.toHaveBeenCalled();
    });
  });
});

describe('PaymentsService — refunds made in Stripe', () => {
  const refunded = (amount: number) =>
    ({ type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', amount_refunded: amount } } }) as never;
  const paid = { paymentStatus: 'CAPTURED', status: 'READY' };

  it('records a partial refund and keeps the points', async () => {
    const t = await buildWithOrder(paid);
    await t.service.handleWebhookEvent(refunded(500));
    expect(t.row).toMatchObject({ refundedInCents: 500, paymentStatus: 'PARTIALLY_REFUNDED', status: 'READY' });
    expect(t.loyalty.reverseOrderEarn).not.toHaveBeenCalled();
  });

  it('records a full refund and returns the points', async () => {
    const t = await buildWithOrder(paid);
    await t.service.handleWebhookEvent(refunded(1500));
    expect(t.row).toMatchObject({ refundedInCents: 1500, paymentStatus: 'REFUNDED', status: 'REFUNDED' });
    expect(t.loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(t.loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
    expect(t.realtime.emitOrderStatusById).toHaveBeenCalledExactlyOnceWith('o1', 'REFUNDED');
  });

  it('keeps the larger amount when an older event arrives last', async () => {
    const t = await buildWithOrder(paid);
    await t.service.handleWebhookEvent(refunded(1500));
    await t.service.handleWebhookEvent(refunded(500));
    expect(t.row).toMatchObject({ refundedInCents: 1500, paymentStatus: 'REFUNDED' });
  });

  it('keeps a cancelled order cancelled', async () => {
    const t = await buildWithOrder({ ...paid, status: 'CANCELLED' });
    await t.service.handleWebhookEvent(refunded(1500));
    expect(t.row).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
    expect(t.realtime.emitOrderStatusById).not.toHaveBeenCalled();
  });

  it('returns the points on a retry when the first try stopped after saving the refund', async () => {
    const t = await buildWithOrder(paid);
    t.loyalty.reverseOrderEarn.mockRejectedValueOnce(new Error('db down'));
    await expect(t.service.handleWebhookEvent(refunded(1500))).rejects.toThrow('db down');
    await t.service.handleWebhookEvent(refunded(1500));
    expect(t.loyalty.reverseOrderEarn).toHaveBeenCalledTimes(2);
    expect(t.loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });

  it('ignores a charge that is not for an order', async () => {
    const t = await buildWithOrder({ stripePaymentIntentId: 'pi_other' });
    await t.service.handleWebhookEvent(refunded(1500));
    expect(t.row.refundedInCents).toBe(0);
  });
});

describe('PaymentsService — refundOrder', () => {
  const paid = { paymentStatus: 'CAPTURED', status: 'CONFIRMED' };
  const firstItem = { itemId: 'i1', fromQuantity: 1, toQuantity: 0 };
  const secondItem = { itemId: 'i2', fromQuantity: 1, toQuantity: 0 };

  it('returns the points on a full refund', async () => {
    const t = await buildWithOrder(paid);
    await t.service.refundOrder('o1', 'org_1', {});
    expect(t.row).toMatchObject({ refundedInCents: 1500, paymentStatus: 'REFUNDED', status: 'REFUNDED' });
    expect(t.loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(t.loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });

  it('uses the key from the caller, or else the order and amount', async () => {
    const t = await buildWithOrder(paid);
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 500, idempotencyKey: 'abc' });
    await t.service.refundOrder('o1', 'org_1', {});
    expect(t.refund.mock.calls.map(([, opts]) => opts.idempotencyKey)).toEqual(['refund-o1-abc', 'refund-o1-1000']);
  });

  it('counts a repeat with the same key once', async () => {
    const t = await buildWithOrder(paid);
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 500, idempotencyKey: 'abc' });
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 500, idempotencyKey: 'abc' });
    expect(t.row).toMatchObject({ refundedInCents: 500, paymentStatus: 'PARTIALLY_REFUNDED' });
  });

  it('keeps the larger total when a webhook for a later refund is saved first', async () => {
    const t = await buildWithOrder(paid);
    t.refund.mockImplementationOnce(() => {
      t.row.refundedInCents = 1000;
      return Promise.resolve({ id: 're_1', amount: 500, metadata: {}, charge: { amount_refunded: 500 } } as never);
    });
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 500 });
    expect(t.row.refundedInCents).toBe(1000);
  });

  it('sends a refund for each of two items with the same price', async () => {
    const t = await buildWithOrder(paid);
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 500, itemChange: firstItem });
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 500, itemChange: secondItem });
    expect(t.sent.map((r) => r.amount)).toEqual([500, 500]);
    expect(t.row).toMatchObject({ refundedInCents: 1000, paymentStatus: 'PARTIALLY_REFUNDED' });
  });

  it('sends nothing more when an item change is retried, even if less is left to refund', async () => {
    const t = await buildWithOrder(paid);
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 1000, itemChange: firstItem });
    await t.service.refundOrder('o1', 'org_1', { amountInCents: 500, itemChange: firstItem });
    expect(t.sent.map((r) => r.amount)).toEqual([1000]);
    expect(t.row.refundedInCents).toBe(1000);
  });

  it('records a refund on a retry when the first try stopped before saving it', async () => {
    const t = await buildWithOrder(paid);
    t.prisma.order.updateMany.mockRejectedValueOnce(new Error('db down'));
    const run = () => t.service.refundOrder('o1', 'org_1', { amountInCents: 500, itemChange: firstItem });
    await expect(run()).rejects.toThrow('db down');
    await run();
    expect(t.sent).toHaveLength(1);
    expect(t.row).toMatchObject({ refundedInCents: 500, paymentStatus: 'PARTIALLY_REFUNDED' });
  });

  it('refuses a different change to an item that was already refunded from the same quantity', async () => {
    const t = await buildWithOrder(paid);
    t.refund.mockRejectedValueOnce(new Stripe.errors.StripeIdempotencyError({ message: 'x' } as never));
    await expect(
      t.service.refundOrder('o1', 'org_1', { amountInCents: 500, itemChange: firstItem }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(t.row.refundedInCents).toBe(0);
  });
});
