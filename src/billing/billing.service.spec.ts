import { BillingService } from './billing.service';

describe('BillingService — subscription webhooks', () => {
  const event = {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    metadata: { organizationId: 'org_1' },
    items: { data: [{ price: { id: 'price_1', lookup_key: 'base_monthly' }, current_period_end: 1_800_000_000 }] },
    trial_end: null,
    cancel_at_period_end: false,
  };

  function setup(current: Record<string, unknown>) {
    const subscription = { upsert: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const retrieve = vi.fn().mockResolvedValue({ ...event, ...current });
    const service = new BillingService({ subscription } as never, { subscriptions: { retrieve } } as never);
    return { service, subscription, retrieve };
  }

  it('saves what Stripe says now, not what an old event said', async () => {
    const { service, subscription, retrieve } = setup({ status: 'past_due' });
    await service.handleSubscriptionEvent(event as never);
    expect(retrieve).toHaveBeenCalledWith('sub_1');
    expect(subscription.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ status: 'PAST_DUE' }) }),
    );
  });

  it('only touches its own row when the subscription has since been cancelled', async () => {
    const { service, subscription } = setup({ status: 'canceled' });
    await service.handleSubscriptionEvent(event as never);
    expect(subscription.upsert).not.toHaveBeenCalled();
    expect(subscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripeSubscriptionId: 'sub_1' } }),
    );
  });

  it('fails when the cancellation cannot be saved, so Stripe sends it again', async () => {
    const { service, subscription } = setup({});
    subscription.updateMany.mockRejectedValue(new Error('db down'));
    await expect(service.handleSubscriptionDeleted(event as never)).rejects.toThrow('db down');
  });

  it('ignores the cancellation of an unknown subscription', async () => {
    const { service, subscription } = setup({});
    subscription.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.handleSubscriptionDeleted(event as never)).resolves.toBeUndefined();
  });
});
