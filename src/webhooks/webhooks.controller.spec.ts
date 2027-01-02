import { WebhooksController } from './webhooks.controller';

describe('WebhooksController — Stripe', () => {
  function setup(type: string) {
    const seen = new Map<string, unknown>();
    const cache = {
      get: vi.fn((key: string) => Promise.resolve(seen.get(key))),
      set: vi.fn((key: string, value: unknown) => Promise.resolve(seen.set(key, value))),
    };
    const payments = { handleWebhookEvent: vi.fn().mockResolvedValue(undefined) };
    const stripe = { webhooks: { constructEvent: () => ({ id: 'evt_1', type, data: { object: {} } }) } };
    const unused = {} as never;
    const controller = new WebhooksController(
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      payments as never,
      stripe as never,
      cache as never,
    );
    const send = () => controller.handleStripeWebhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    return { send, payments };
  }

  beforeEach(() => vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test'));
  afterEach(() => vi.unstubAllEnvs());

  it('processes an event again when the first try failed, then skips repeats', async () => {
    const { send, payments } = setup('payment_intent.succeeded');
    payments.handleWebhookEvent.mockRejectedValueOnce(new Error('db down'));
    await expect(send()).rejects.toThrow('db down');
    await expect(send()).resolves.toEqual({ received: true });
    await expect(send()).resolves.toEqual({ received: true });
    expect(payments.handleWebhookEvent).toHaveBeenCalledTimes(2);
  });

  it('passes refunds on to payments', async () => {
    const { send, payments } = setup('charge.refunded');
    await send();
    expect(payments.handleWebhookEvent).toHaveBeenCalledOnce();
  });
});
