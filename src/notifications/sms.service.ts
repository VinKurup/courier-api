import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { NOTIFICATION_QUEUE } from 'src/queues/queues.module';
import { TwilioClient } from './twilio.client';
import { toE164 } from './phone.util';

export const SEND_SMS_JOB = 'send-sms';

export interface SendSmsJobData {
  /** E.164 destination */
  to: string;
  body: string;
}

interface SmsContext {
  to: string;
  restaurantName: string;
}

/**
 * Transactional SMS, mirroring EmailService. Enqueues onto the shared
 * NOTIFICATION_QUEUE; NotificationsProcessor calls deliverQueuedSms. Every
 * send is consent-gated and best-effort — a skip or failure never blocks the
 * order flow (email is the guaranteed channel).
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly twilio: TwilioClient,
    @InjectQueue(NOTIFICATION_QUEUE) private readonly queue: Queue,
  ) {}

  async sendOrderReady(orderId: string): Promise<void> {
    const ctx = await this.loadSmsContext(orderId);
    if (!ctx) return;
    await this.enqueue(ctx.to, `${ctx.restaurantName}: your order is ready for pickup!`, `sms-ready:${orderId}`);
  }

  async sendOrderCancelled(orderId: string): Promise<void> {
    const ctx = await this.loadSmsContext(orderId);
    if (!ctx) return;
    await this.enqueue(ctx.to, `${ctx.restaurantName}: your order was cancelled.`, `sms-cancelled:${orderId}`);
  }

  /** Called by NotificationsProcessor for SEND_SMS_JOB. */
  async deliverQueuedSms(data: SendSmsJobData): Promise<void> {
    await this.twilio.send({ to: data.to, body: data.body });
  }

  private async enqueue(to: string, body: string, idempotencyKey: string): Promise<void> {
    await this.queue.add(
      SEND_SMS_JOB,
      { to, body } satisfies SendSmsJobData,
      {
        jobId: idempotencyKey.replace(/:/g, '-'),
        attempts: 5,
        backoff: { type: 'exponential', delay: 5_000 },
      },
    );
  }

  /**
   * Load the minimal data an SMS needs, applying the send gate. Returns null
   * (with a structured debug log) whenever the text shouldn't be sent: order
   * missing, no Customer row, not opted in, or no parseable phone.
   */
  private async loadSmsContext(orderId: string): Promise<SmsContext | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { name: true } },
        customer: { select: { id: true, smsOptIn: true, phone: true } },
      },
    });
    if (!order) {
      this.logger.warn(`skip sms: order ${orderId} not found`);
      return null;
    }
    if (!order.customer) {
      this.logger.debug(`skip sms: order ${orderId} has no Customer row`);
      return null;
    }
    if (!order.customer.smsOptIn) {
      this.logger.debug(`skip sms: customer ${order.customer.id} not opted in`);
      return null;
    }
    const rawPhone = order.customerPhone ?? order.customer.phone ?? null;
    const to = rawPhone ? toE164(rawPhone) : null;
    if (!to) {
      this.logger.debug(`skip sms: order ${orderId} has no sendable phone`);
      return null;
    }
    return { to, restaurantName: order.restaurant.name };
  }
}
