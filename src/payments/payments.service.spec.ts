import { Test } from '@nestjs/testing';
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

describe('PaymentsService — capture idempotency', () => {
  let deps: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    deps = makeDeps();
  });

  it('dispatches when the CAS flips PENDING→CAPTURED (count 1)', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 1 });
    deps.prisma.order.findUnique.mockResolvedValue({ customerId: 'c1', loyaltyRewardId: null, loyaltyPointsSpent: 0 }); // handler reads loyalty fields after the CAS; null reward = no redemption
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.prisma.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', paymentStatus: 'PENDING' },
      data: expect.objectContaining({ paymentStatus: 'CAPTURED', stripePaymentIntentId: 'pi_1' }),
    });
    expect(deps.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });

  it('does not dispatch when the CAS loses the race (count 0)', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 0 });
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.dispatch.dispatchOrder).not.toHaveBeenCalled();
  });

  it('applies the redemption when the captured order has a stamped reward', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 1 });
    deps.prisma.order.findUnique.mockResolvedValue({
      customerId: 'c1',
      loyaltyRewardId: 'rw_1',
      loyaltyPointsSpent: 200,
    });
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.loyalty.applyRedemption).toHaveBeenCalledExactlyOnceWith({
      customerId: 'c1',
      rewardId: 'rw_1',
      orderId: 'o1',
      pointCost: 200,
    });
    expect(deps.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });

  it('skips redemption when the order has no reward', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 1 });
    deps.prisma.order.findUnique.mockResolvedValue({ customerId: 'c1', loyaltyRewardId: null, loyaltyPointsSpent: 0 });
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.loyalty.applyRedemption).not.toHaveBeenCalled();
  });

  it('still dispatches when applyRedemption throws (debit is best-effort)', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 1 });
    deps.prisma.order.findUnique.mockResolvedValue({
      customerId: 'c1',
      loyaltyRewardId: 'rw_1',
      loyaltyPointsSpent: 200,
    });
    deps.loyalty.applyRedemption.mockRejectedValue(new Error('loyalty db down'));
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });
});

describe('PaymentsService — refund reverses redemption', () => {
  it('reverses redemption on a full refund via refundOrder', async () => {
    const deps = makeDeps();
    deps.prisma.order.findUnique.mockResolvedValue({
      id: 'o1',
      restaurant: { organizationId: 'org_1' },
      paymentMethod: 'ONLINE',
      stripePaymentIntentId: 'pi_1',
      paymentStatus: 'CAPTURED',
      totalInCents: 1500,
      refundedInCents: 0,
      refundReason: null,
      refundedBy: null,
    });
    deps.prisma.order.update.mockResolvedValue({ id: 'o1' });
    (deps.stripe as any).refunds = { create: vi.fn().mockResolvedValue({ id: 're_1' }) };
    const service = await build(deps);

    await service.refundOrder('o1', 'org_1', {});

    expect(deps.loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(deps.loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });
});

describe('PaymentsService — refund idempotency key', () => {
  function capturedOrder() {
    return {
      id: 'o1',
      restaurant: { organizationId: 'org_1' },
      paymentMethod: 'ONLINE',
      stripePaymentIntentId: 'pi_1',
      paymentStatus: 'CAPTURED',
      totalInCents: 1500,
      refundedInCents: 0,
      refundReason: null,
      refundedBy: null,
    };
  }

  it('uses the client-supplied key and never embeds refundedInCents', async () => {
    const deps = makeDeps();
    deps.prisma.order.findUnique.mockResolvedValue(capturedOrder());
    deps.prisma.order.update.mockResolvedValue({ id: 'o1' });
    const create = vi.fn().mockResolvedValue({ id: 're_1' });
    (deps.stripe as any).refunds = { create };
    const service = await build(deps);

    await service.refundOrder('o1', 'org_1', { idempotencyKey: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });

    const optsArg = create.mock.calls[0][1];
    expect(optsArg.idempotencyKey).toBe('refund-o1-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    expect(optsArg.idempotencyKey).not.toContain('-0-'); // refundedInCents is gone
  });

  it('falls back to a refundedInCents-free key when no key is supplied', async () => {
    const deps = makeDeps();
    deps.prisma.order.findUnique.mockResolvedValue(capturedOrder());
    deps.prisma.order.update.mockResolvedValue({ id: 'o1' });
    const create = vi.fn().mockResolvedValue({ id: 're_1' });
    (deps.stripe as any).refunds = { create };
    const service = await build(deps);

    await service.refundOrder('o1', 'org_1', {});

    const optsArg = create.mock.calls[0][1];
    expect(optsArg.idempotencyKey).toBe('refund-o1-1500'); // refund-${id}-${amount}, amount defaulted to full
  });
});
