import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Liquid } from 'liquidjs';
import * as path from 'path';
import * as crypto from 'crypto';
import { formatInTimeZone } from 'date-fns-tz';
import { PrismaService } from 'src/prisma/prisma.service';
import { NOTIFICATION_QUEUE } from 'src/queues/queues.module';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { ResendClient, SendInput } from './resend.client';

export const SEND_EMAIL_JOB = 'send';
export const RESERVATION_REMINDER_JOB = 'reservation-reminder';

export interface SendEmailJobData {
  to: string;
  fromName: string;
  replyTo: string | null;
  subject: string;
  html: string;
  tag: string;
  /** Deterministic key so retries inside a single job don't duplicate sends. */
  idempotencyKey: string;
}

export interface ReservationReminderJobData {
  reservationId: string;
}

/**
 * Send window for the 24h reservation reminder. If `reservedAt - 24h` is in
 * the past at booking time (i.e. <24h lead time), we still send a reminder —
 * just clamped to ~30s out so the customer gets *something* shortly after the
 * confirmation. Skip the reminder entirely for sub-30-minute bookings.
 */
const REMINDER_LEAD_MS = 24 * 60 * 60 * 1000;
const REMINDER_MIN_DELAY_MS = 30 * 1000;
const REMINDER_MIN_LEAD_MS = 30 * 60 * 1000;

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly liquid: Liquid;
  private readonly fromAddress: string;
  private readonly appPublicUrl: string;
  private readonly unsubscribeSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly resend: ResendClient,
    private readonly loyalty: LoyaltyService,
    @InjectQueue(NOTIFICATION_QUEUE) private readonly queue: Queue,
  ) {
    this.liquid = new Liquid({
      root: path.join(__dirname, 'templates'),
      extname: '.liquid',
      cache: process.env.NODE_ENV === 'production',
    });
    this.fromAddress = process.env.EMAIL_FROM_ADDRESS ?? 'orders@notifications.runyourtable.com';
    this.appPublicUrl = process.env.APP_PUBLIC_URL ?? 'https://app.runyourtable.com';
    this.unsubscribeSecret = process.env.APP_UNSUBSCRIBE_SECRET ?? '';
    if (!this.unsubscribeSecret) {
      this.logger.warn('APP_UNSUBSCRIBE_SECRET not set — unsubscribe links will be unverifiable.');
    }
  }

  // ─── Public send methods ───────────────────────────────────────────────────

  async sendOrderConfirmed(orderId: string): Promise<void> {
    const ctx = await this.loadOrderContext(orderId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'order-confirmed',
      subject: `Order #${ctx.order.orderNumber} confirmed — ${ctx.restaurant.name}`,
      preheader: `Thanks for your order. We've received it.`,
      tag: 'order-confirmed',
      idempotencyKey: `order-confirmed:${orderId}`,
    });
  }

  async sendOrderReady(orderId: string): Promise<void> {
    const ctx = await this.loadOrderContext(orderId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'order-ready',
      subject: `Your order is ready to pick up — ${ctx.restaurant.name}`,
      preheader: `Order #${ctx.order.orderNumber} is packed and waiting.`,
      tag: 'order-ready',
      idempotencyKey: `order-ready:${orderId}`,
    });
  }

  async sendOrderOutForDelivery(orderId: string): Promise<void> {
    const ctx = await this.loadOrderContext(orderId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'order-out-for-delivery',
      subject: `Your order is on the way — ${ctx.restaurant.name}`,
      preheader: `A courier just picked up order #${ctx.order.orderNumber}.`,
      tag: 'order-out-for-delivery',
      idempotencyKey: `order-out-for-delivery:${orderId}`,
    });
  }

  async sendOrderDelivered(orderId: string): Promise<void> {
    const ctx = await this.loadOrderContext(orderId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'order-delivered',
      subject: `Your order has been delivered — ${ctx.restaurant.name}`,
      preheader: `Order #${ctx.order.orderNumber} just arrived. Enjoy!`,
      tag: 'order-delivered',
      idempotencyKey: `order-delivered:${orderId}`,
    });
  }

  async sendOrderCancelled(orderId: string): Promise<void> {
    const ctx = await this.loadOrderContext(orderId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'order-cancelled',
      subject: `Order #${ctx.order.orderNumber} cancelled — ${ctx.restaurant.name}`,
      preheader: `Your order has been cancelled.`,
      tag: 'order-cancelled',
      idempotencyKey: `order-cancelled:${orderId}`,
    });
  }

  async sendReservationConfirmed(reservationId: string): Promise<void> {
    const ctx = await this.loadReservationContext(reservationId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'reservation-confirmed',
      subject: `Reservation confirmed for ${ctx.reservation.dateFormatted} — ${ctx.restaurant.name}`,
      preheader: `${ctx.reservation.partySize} on ${ctx.reservation.dayName} at ${ctx.reservation.timeFormatted}.`,
      tag: 'reservation-confirmed',
      idempotencyKey: `reservation-confirmed:${reservationId}`,
    });
  }

  async sendReservationReminder(reservationId: string): Promise<void> {
    const ctx = await this.loadReservationContext(reservationId);
    if (!ctx) return;
    // Skip if the reservation is no longer active.
    if (ctx.reservation.status !== 'CONFIRMED') {
      this.logger.debug(`Skip reminder: reservation ${reservationId} status=${ctx.reservation.status}`);
      return;
    }
    await this.renderAndEnqueue({
      ctx,
      template: 'reservation-reminder',
      subject: `Reminder: your reservation at ${ctx.restaurant.name}`,
      preheader: `${ctx.reservation.dateFormatted} at ${ctx.reservation.timeFormatted}.`,
      tag: 'reservation-reminder',
      idempotencyKey: `reservation-reminder:${reservationId}`,
    });
  }

  async sendReservationCancelled(reservationId: string): Promise<void> {
    const ctx = await this.loadReservationContext(reservationId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'reservation-cancelled',
      subject: `Reservation cancelled — ${ctx.restaurant.name}`,
      preheader: `Your reservation has been cancelled.`,
      tag: 'reservation-cancelled',
      idempotencyKey: `reservation-cancelled:${reservationId}`,
    });
  }

  // ─── Reservation reminder scheduling (delayed jobs) ────────────────────────

  /**
   * Schedule a 24h reminder for a confirmed reservation. Uses a deterministic
   * job ID so we can find + remove it later without storing the BullMQ job id
   * on the Reservation row.
   *
   * Bookings <30 min from now skip the reminder (no point); bookings <24h out
   * get an immediate reminder (clamped to 30s) so the customer still gets one.
   */
  async scheduleReservationReminder(reservationId: string, reservedAt: Date): Promise<void> {
    const leadMs = reservedAt.getTime() - Date.now();
    if (leadMs < REMINDER_MIN_LEAD_MS) {
      this.logger.debug(`Skip scheduling reminder: reservation ${reservationId} <30min out`);
      return;
    }
    const delayMs = Math.max(REMINDER_MIN_DELAY_MS, leadMs - REMINDER_LEAD_MS);
    await this.queue.add(
      RESERVATION_REMINDER_JOB,
      { reservationId } satisfies ReservationReminderJobData,
      {
        delay: delayMs,
        jobId: reminderJobId(reservationId),
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
      },
    );
    this.logger.log(`Scheduled reminder for reservation ${reservationId} in ${Math.round(delayMs / 60000)}min`);
  }

  async cancelReservationReminder(reservationId: string): Promise<void> {
    const job = await this.queue.getJob(reminderJobId(reservationId));
    if (job) {
      await job.remove();
      this.logger.debug(`Removed pending reminder for reservation ${reservationId}`);
    }
  }

  // ─── Unsubscribe token (HMAC-signed, stateless) ────────────────────────────

  /**
   * Produce an unsubscribe token of the form `<id>.<sig>` where both parts are
   * base64url. The id is the customer's cuid; sig is HMAC-SHA256 of the id
   * using APP_UNSUBSCRIBE_SECRET. The id itself never appears un-encoded in
   * URLs, logs, or analytics — only the encoded token does.
   */
  generateUnsubscribeToken(customerId: string): string {
    const idPart = base64url(Buffer.from(customerId, 'utf8'));
    const sig = crypto.createHmac('sha256', this.unsubscribeSecret).update(customerId).digest();
    return `${idPart}.${base64url(sig)}`;
  }

  /** Verify a token; return the customerId if valid, null otherwise. */
  verifyUnsubscribeToken(token: string): string | null {
    if (!this.unsubscribeSecret) return null;
    const [idPart, sigPart] = token.split('.');
    if (!idPart || !sigPart) return null;
    let customerId: string;
    let providedSig: Buffer;
    try {
      customerId = base64urlDecode(idPart).toString('utf8');
      providedSig = base64urlDecode(sigPart);
    } catch {
      return null;
    }
    const expectedSig = crypto.createHmac('sha256', this.unsubscribeSecret).update(customerId).digest();
    if (providedSig.length !== expectedSig.length) return null;
    return crypto.timingSafeEqual(providedSig, expectedSig) ? customerId : null;
  }

  // ─── Internal: process a queued send job ───────────────────────────────────

  /** Called by NotificationsProcessor for SEND_EMAIL_JOB. */
  async deliverQueuedEmail(data: SendEmailJobData): Promise<void> {
    await this.resend.send({
      from: `${data.fromName} <${this.fromAddress}>`,
      to: data.to,
      replyTo: data.replyTo ?? undefined,
      subject: data.subject,
      html: data.html,
      headers: { 'X-Entity-Ref-ID': data.idempotencyKey },
      tags: [{ name: 'type', value: data.tag }],
    } satisfies SendInput);
  }

  // ─── Internal helpers ──────────────────────────────────────────────────────

  private async renderAndEnqueue(opts: {
    ctx: OrderContext | ReservationContext;
    template: string;
    subject: string;
    preheader: string;
    tag: string;
    idempotencyKey: string;
  }): Promise<void> {
    const { ctx, template, subject, preheader, tag, idempotencyKey } = opts;
    const unsubscribeUrl = `${this.appPublicUrl}/u/${this.generateUnsubscribeToken(ctx.customerId)}`;
    const vars: Record<string, unknown> = {
      subject,
      preheader,
      unsubscribeUrl,
      customerFirstName: ctx.firstName,
      restaurant: ctx.restaurantVars,
    };
    if (ctx.kind === 'order') {
      vars.order = ctx.order;
      vars.totals = ctx.totals;
      vars.loyalty = ctx.loyalty;
    } else {
      vars.reservation = ctx.reservation;
    }
    const body = await this.liquid.renderFile(template, vars);
    const html = await this.liquid.renderFile('_layout', { ...vars, body });

    await this.queue.add(
      SEND_EMAIL_JOB,
      {
        to: ctx.toEmail,
        fromName: ctx.restaurant.name,
        replyTo: ctx.restaurant.email ?? null,
        subject,
        html,
        tag,
        idempotencyKey,
      } satisfies SendEmailJobData,
      {
        jobId: idempotencyKey.replace(/:/g, '-'),
        attempts: 5,
        backoff: { type: 'exponential', delay: 5_000 },
      },
    );
  }

  /**
   * Pull everything an order email needs in one go. Returns null with a
   * structured log line when the email shouldn't be sent (no address, opted
   * out, restaurant missing). Never throws on missing data.
   */
  private async loadOrderContext(orderId: string): Promise<OrderContext | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: true,
        customer: {
          select: { id: true, firstName: true, emailOptOut: true, email: true, accountId: true },
        },
        items: { include: { modifiers: true } },
      },
    });
    if (!order) {
      this.logger.warn(`skip email: order ${orderId} not found`);
      return null;
    }
    const toEmail = order.customerEmail ?? order.customer?.email ?? null;
    if (!toEmail) {
      this.logger.debug(`skip email: order ${orderId} has no customer email`);
      return null;
    }
    if (!order.customer) {
      this.logger.debug(`skip email: order ${orderId} has no Customer row (cannot honor opt-out)`);
      return null;
    }
    if (order.customer.emailOptOut) {
      this.logger.debug(`skip email: customer ${order.customer.id} opted out`);
      return null;
    }

    const firstName = (order.customer.firstName || order.customerName.split(/\s+/)[0] || 'there').trim();

    // Guests (no accountId) don't accrue loyalty — skip the preview so the
    // template doesn't render the "you'll earn N points" line for them.
    const pointsToEarn = order.customer.accountId
      ? await this.loyalty.previewEarn(order.restaurant.organizationId, order.subtotalInCents)
      : 0;

    return {
      kind: 'order',
      customerId: order.customer.id,
      firstName,
      toEmail,
      restaurant: { name: order.restaurant.name, email: order.restaurant.email },
      restaurantVars: restaurantToVars(order.restaurant),
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        type: order.type,
        paymentMethod: order.paymentMethod,
        deliveryAddress: order.deliveryAddress,
        cancellationReason: order.cancellationReason,
        courierTrackingUrl: order.courierTrackingUrl,
        items: order.items.map((it) => ({
          name: it.name,
          quantity: it.quantity,
          notes: it.notes,
          totalFormatted: formatCents(it.totalInCents),
          modifiers: it.modifiers.map((m) => ({ name: m.name })),
        })),
      },
      totals: {
        subtotal: formatCents(order.subtotalInCents),
        tax: formatCents(order.taxInCents),
        delivery: formatCents(order.deliveryFeeInCents),
        tip: order.tipInCents > 0 ? formatCents(order.tipInCents) : null,
        discount: order.discountInCents > 0 ? formatCents(order.discountInCents) : null,
        total: formatCents(order.totalInCents),
      },
      loyalty: { pointsToEarn },
    };
  }

  private async loadReservationContext(reservationId: string): Promise<ReservationContext | null> {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id: reservationId },
      include: {
        restaurant: true,
        customer: { select: { id: true, firstName: true, emailOptOut: true, email: true } },
      },
    });
    if (!reservation) {
      this.logger.warn(`skip email: reservation ${reservationId} not found`);
      return null;
    }
    const toEmail = reservation.customerEmail ?? reservation.customer?.email ?? null;
    if (!toEmail) {
      this.logger.debug(`skip email: reservation ${reservationId} has no customer email`);
      return null;
    }
    if (!reservation.customer) {
      this.logger.debug(`skip email: reservation ${reservationId} has no Customer row`);
      return null;
    }
    if (reservation.customer.emailOptOut) {
      this.logger.debug(`skip email: customer ${reservation.customer.id} opted out`);
      return null;
    }

    const firstName = (reservation.customer.firstName || reservation.customerName.split(/\s+/)[0] || 'there').trim();
    const tz = reservation.restaurant.timezone || 'UTC';
    const reservedAt = reservation.reservedAt;

    return {
      kind: 'reservation',
      customerId: reservation.customer.id,
      firstName,
      toEmail,
      restaurant: { name: reservation.restaurant.name, email: reservation.restaurant.email },
      restaurantVars: restaurantToVars(reservation.restaurant),
      reservation: {
        id: reservation.id,
        partySize: reservation.partySize,
        durationMinutes: reservation.durationMinutes,
        status: reservation.status,
        cancellationReason: reservation.cancellationReason,
        dayName: formatInTimeZone(reservedAt, tz, 'EEEE'),
        dateFormatted: formatInTimeZone(reservedAt, tz, 'MMMM d, yyyy'),
        timeFormatted: formatInTimeZone(reservedAt, tz, 'h:mm a'),
      },
    };
  }
}

// ─── Module-private helpers ──────────────────────────────────────────────────

function reminderJobId(reservationId: string): string {
  return `reservation-reminder-${reservationId}`;
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(s: string): Buffer {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  return Buffer.from(padded + pad, 'base64');
}

/** Format integer cents as a $X.XX string. CAD throughout the platform. */
function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remainder = (abs % 100).toString().padStart(2, '0');
  return `${sign}$${dollars}.${remainder}`;
}

function restaurantToVars(r: { name: string; address: string | null; city: string; phone: string }): RestaurantVars {
  return { name: r.name, address: r.address ?? null, city: r.city, phone: r.phone };
}

interface RestaurantVars {
  name: string;
  address: string | null;
  city: string;
  phone: string;
}

interface BaseContext {
  customerId: string;
  firstName: string;
  toEmail: string;
  restaurant: { name: string; email: string | null };
  restaurantVars: RestaurantVars;
}

interface OrderVars {
  id: string;
  orderNumber: number;
  type: string;
  paymentMethod: string | null;
  deliveryAddress: string | null;
  cancellationReason: string | null;
  courierTrackingUrl: string | null;
  items: Array<{
    name: string;
    quantity: number;
    notes: string | null;
    totalFormatted: string;
    modifiers: Array<{ name: string }>;
  }>;
}

interface TotalsVars {
  subtotal: string;
  tax: string;
  delivery: string;
  tip: string | null;
  discount: string | null;
  total: string;
}

interface ReservationVars {
  id: string;
  partySize: number;
  durationMinutes: number;
  status: string;
  cancellationReason: string | null;
  dayName: string;
  dateFormatted: string;
  timeFormatted: string;
}

interface LoyaltyVars {
  pointsToEarn: number;
}

interface OrderContext extends BaseContext {
  kind: 'order';
  order: OrderVars;
  totals: TotalsVars;
  loyalty: LoyaltyVars;
}

interface ReservationContext extends BaseContext {
  kind: 'reservation';
  reservation: ReservationVars;
}
