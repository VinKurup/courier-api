import { PosService } from './pos.service';

const PICKUP = '2026-12-30T18:55:00.000Z';

function build(...orders: object[]) {
  const findFirst = vi.fn();
  for (const o of orders) {
    findFirst.mockResolvedValueOnce({
      id: 'o1',
      status: 'PENDING',
      estimatedReadyAt: null,
      readyAt: null,
      restaurant: { organizationId: 'org_1' },
      ...o,
    });
  }
  findFirst.mockResolvedValue(null);
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const dispatch = { cancelOrder: vi.fn(), creditLoyaltyOnPickupReady: vi.fn() };
  const email = { sendOrderAccepted: vi.fn(), sendOrderReady: vi.fn(), sendOrderPickedUp: vi.fn() };
  const service = new PosService(
    { order: { findFirst, updateMany } } as never,
    dispatch as never,
    email as never,
    { record: vi.fn() } as never,
    { emitOrderAcked: vi.fn(), emitOrderStatus: vi.fn() } as never,
  );
  const send = (dto: object) => service.updateStatus('r1', 'o1', dto as never);
  return { service, send, findFirst, updateMany, dispatch, email };
}

describe('PosService.updateStatus', () => {
  it('accepts with a pickup time and emails the guest', async () => {
    const t = build({});
    expect(await t.send({ status: 'accepted', pickupAt: PICKUP })).toEqual({
      id: 'o1',
      status: 'accepted',
      pickupAt: new Date(PICKUP),
    });
    expect(t.findFirst.mock.calls[0][0].where).toEqual({ id: 'o1', restaurantId: 'r1', acceptBy: { not: null } });
    expect(t.email.sendOrderAccepted).toHaveBeenCalledOnce();
  });

  it('does nothing on a repeat, even a late one', async () => {
    const accepted = { estimatedReadyAt: new Date(PICKUP) };
    const t = build({ status: 'CONFIRMED', ...accepted }, { status: 'PREPARING', ...accepted }, { status: 'READY' });
    await t.send({ status: 'accepted', pickupAt: PICKUP });
    expect((await t.send({ status: 'accepted', pickupAt: PICKUP })).status).toBe('preparing');
    await t.send({ status: 'ready' });
    expect(t.updateMany).not.toHaveBeenCalled();
    expect(t.email.sendOrderAccepted).not.toHaveBeenCalled();
    expect(t.email.sendOrderReady).not.toHaveBeenCalled();
  });

  it('credits points and emails only the first time an order is ready', async () => {
    const t = build({ status: 'PREPARING' }, { status: 'PREPARING', readyAt: new Date() });
    await t.send({ status: 'ready' });
    await t.send({ status: 'ready' });
    expect(t.dispatch.creditLoyaltyOnPickupReady).toHaveBeenCalledOnce();
    expect(t.email.sendOrderReady).toHaveBeenCalledOnce();
  });

  it('credits points when "ready" is skipped, without the ready email', async () => {
    const t = build({ status: 'CONFIRMED' });
    await t.send({ status: 'picked_up' });
    expect(t.dispatch.creditLoyaltyOnPickupReady).toHaveBeenCalledOnce();
    expect(t.email.sendOrderReady).not.toHaveBeenCalled();
    expect(t.email.sendOrderPickedUp).toHaveBeenCalledOnce();
  });

  it('refuses to accept an order that was cancelled in the same moment', async () => {
    const t = build({}, { status: 'CANCELLED' });
    t.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(t.send({ status: 'accepted', pickupAt: PICKUP })).rejects.toMatchObject({
      response: { code: 'order_cancelled' },
    });
    expect(t.email.sendOrderAccepted).not.toHaveBeenCalled();
  });

  it('refuses changes after pickup and unknown orders', async () => {
    const t = build({ status: 'PICKED_UP' });
    await expect(t.send({ status: 'cancelled', reason: 'x' })).rejects.toMatchObject({
      response: { code: 'order_finished' },
    });
    await expect(t.send({ status: 'ready' })).rejects.toThrow('Order not found');
  });
});

describe('PosService.confirmReceived', () => {
  it('clears only the confirmed version', async () => {
    const t = build({});
    await t.service.confirmReceived('r1', 'o1', 1);
    expect(t.updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', posPendingVersion: 1 },
      data: { posPendingVersion: null },
    });
  });
});
