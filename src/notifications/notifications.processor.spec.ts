import { describe, it, expect, vi } from 'vitest';
import { NotificationsProcessor } from './notifications.processor.js';
import { SEND_SMS_JOB } from './sms.service.js';

describe('NotificationsProcessor', () => {
  it('routes SEND_SMS_JOB to SmsService.deliverQueuedSms', async () => {
    const email = { deliverQueuedEmail: vi.fn(), sendReservationReminder: vi.fn(), sendNewsletterToRecipient: vi.fn() };
    const sms = { deliverQueuedSms: vi.fn() };
    const processor = new NotificationsProcessor(email as any, sms as any);
    await processor.process({ name: SEND_SMS_JOB, data: { to: '+15551234567', body: 'hi' } } as any);
    expect(sms.deliverQueuedSms).toHaveBeenCalledWith({ to: '+15551234567', body: 'hi' });
    expect(email.deliverQueuedEmail).not.toHaveBeenCalled();
  });
});
