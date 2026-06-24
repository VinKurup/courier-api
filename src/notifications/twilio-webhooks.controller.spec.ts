import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TwilioWebhooksController } from './twilio-webhooks.controller.js';

function makeReq(body: Record<string, string>) {
  return { body } as any;
}

describe('TwilioWebhooksController', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.TWILIO_AUTH_TOKEN = 'test-token';
    process.env.TWILIO_INBOUND_WEBHOOK_URL = 'https://api.example.com/webhooks/twilio';
    process.env.TWILIO_WEBHOOK_SKIP_VERIFY = 'true'; // test seam
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('flips smsOptIn=false on STOP', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const controller = new TwilioWebhooksController({ customer: { updateMany } } as any);
    await controller.handle(makeReq({ From: '+15551234567', Body: 'STOP' }), 'sig');
    expect(updateMany).toHaveBeenCalledOnce();
    const arg = updateMany.mock.calls[0][0];
    expect(arg.data.smsOptIn).toBe(false);
    expect(arg.where.smsOptIn).toBe(true);
    expect(arg.where.phone.in).toContain('+15551234567');
  });

  it('flips smsOptIn=true on START', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const controller = new TwilioWebhooksController({ customer: { updateMany } } as any);
    await controller.handle(makeReq({ From: '+15551234567', Body: 'start' }), 'sig');
    const arg = updateMany.mock.calls[0][0];
    expect(arg.data.smsOptIn).toBe(true);
    expect(arg.data.smsOptInSource).toBe('sms-start');
  });

  it('ignores a non-keyword message', async () => {
    const updateMany = vi.fn();
    const controller = new TwilioWebhooksController({ customer: { updateMany } } as any);
    await controller.handle(makeReq({ From: '+15551234567', Body: 'where is my food' }), 'sig');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects a request when required env is missing', async () => {
    delete process.env.TWILIO_AUTH_TOKEN;
    const updateMany = vi.fn();
    const controller = new TwilioWebhooksController({ customer: { updateMany } } as any);
    await expect(controller.handle(makeReq({ From: '+15551234567', Body: 'STOP' }), 'sig')).rejects.toThrow();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects a forged signature when verification is enabled', async () => {
    delete process.env.TWILIO_WEBHOOK_SKIP_VERIFY; // force real verification
    const updateMany = vi.fn();
    const controller = new TwilioWebhooksController({ customer: { updateMany } } as any);
    await expect(
      controller.handle(makeReq({ From: '+15551234567', Body: 'STOP' }), 'definitely-not-a-valid-signature'),
    ).rejects.toThrow();
    expect(updateMany).not.toHaveBeenCalled();
  });
});
