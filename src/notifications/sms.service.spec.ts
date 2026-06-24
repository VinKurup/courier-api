import { describe, it, expect, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { SmsService, SEND_SMS_JOB } from './sms.service.js';
import { TwilioClient } from './twilio.client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NOTIFICATION_QUEUE } from '../queues/queues.module.js';

function buildOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'o1',
    customerPhone: '5551234567',
    restaurant: { name: "Mario's" },
    customer: { id: 'c1', smsOptIn: true, phone: '5551234567' },
    ...overrides,
  };
}

async function build(order: unknown) {
  const queue = { add: vi.fn() };
  const prisma = { order: { findUnique: vi.fn().mockResolvedValue(order) } };
  const moduleRef = await Test.createTestingModule({
    providers: [
      SmsService,
      { provide: PrismaService, useValue: prisma },
      { provide: TwilioClient, useValue: { send: vi.fn() } },
      { provide: getQueueToken(NOTIFICATION_QUEUE), useValue: queue },
    ],
  }).compile();
  return { service: moduleRef.get(SmsService), queue, prisma };
}

describe('SmsService', () => {
  it('enqueues a ready text for an opted-in customer', async () => {
    const { service, queue } = await build(buildOrder());
    await service.sendOrderReady('o1');
    expect(queue.add).toHaveBeenCalledOnce();
    const [jobName, data, opts] = queue.add.mock.calls[0];
    expect(jobName).toBe(SEND_SMS_JOB);
    expect(data).toEqual({ to: '+15551234567', body: "Mario's: your order is ready for pickup!" });
    expect(opts.jobId).toBe('sms-ready-o1');
  });

  it('enqueues a cancelled text', async () => {
    const { service, queue } = await build(buildOrder());
    await service.sendOrderCancelled('o1');
    const [, data] = queue.add.mock.calls[0];
    expect(data.body).toBe("Mario's: your order was cancelled.");
  });

  it('skips when the customer has not opted in', async () => {
    const { service, queue } = await build(buildOrder({ customer: { id: 'c1', smsOptIn: false, phone: '5551234567' } }));
    await service.sendOrderReady('o1');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('skips when there is no Customer row', async () => {
    const { service, queue } = await build(buildOrder({ customer: null }));
    await service.sendOrderReady('o1');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('skips when the phone is unparseable', async () => {
    const { service, queue } = await build(
      buildOrder({ customerPhone: 'junk', customer: { id: 'c1', smsOptIn: true, phone: null } }),
    );
    await service.sendOrderReady('o1');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('delivers a queued sms through TwilioClient', async () => {
    const queue = { add: vi.fn() };
    const send = vi.fn().mockResolvedValue({ sid: 'SM1' });
    const moduleRef = await Test.createTestingModule({
      providers: [
        SmsService,
        { provide: PrismaService, useValue: {} },
        { provide: TwilioClient, useValue: { send } },
        { provide: getQueueToken(NOTIFICATION_QUEUE), useValue: queue },
      ],
    }).compile();
    const service = moduleRef.get(SmsService);
    await service.deliverQueuedSms({ to: '+15551234567', body: 'hi' });
    expect(send).toHaveBeenCalledWith({ to: '+15551234567', body: 'hi' });
  });
});
