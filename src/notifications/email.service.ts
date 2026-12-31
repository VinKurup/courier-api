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
import { signOrderToken } from '../reviews/review-token';
import { signReservationToken } from '../reservations/reservation-token';

export const SEND_EMAIL_JOB = 'send';
export const RESERVATION_REMINDER_JOB = 'reservation-reminder';
export const SEND_NEWSLETTER_JOB = 'send-newsletter';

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

export interface SendNewsletterJobData {
  recipientId: string;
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

  /**
   * The restaurant's POS accepted the order, or changed its pickup time. The
   * caller only sends this on a real change, so every call is a new email.
   */
  async sendOrderAccepted(orderId: string): Promise<void> {
    const ctx = await this.loadOrderContext(orderId);
    if (!ctx) return;
    const { orderNumber, pickupTimeFormatted } = ctx.order;
    await this.renderAndEnqueue({
      ctx,
      template: 'order-confirmed',
      subject: `Order #${orderNumber} accepted, pickup at ${pickupTimeFormatted} — ${ctx.restaurant.name}`,
      preheader: `Your pickup time is ${pickupTimeFormatted}.`,
      tag: 'order-accepted',
      idempotencyKey: `order-accepted:${orderId}:${Date.now()}`,
      extraVars: { accepted: true },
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
    const reviewUrl = await this.buildReviewUrl(ctx.restaurant.organizationId, orderId);
    await this.renderAndEnqueue({
      ctx,
      template: 'order-delivered',
      subject: `Your order has been delivered — ${ctx.restaurant.name}`,
      preheader: `Order #${ctx.order.orderNumber} just arrived. Enjoy!`,
      tag: 'order-delivered',
      idempotencyKey: `order-delivered:${orderId}`,
      extraVars: { reviewUrl },
    });
  }

  async sendOrderPickedUp(orderId: string): Promise<void> {
    const ctx = await this.loadOrderContext(orderId);
    if (!ctx) return;
    const reviewUrl = await this.buildReviewUrl(ctx.restaurant.organizationId, orderId);
    await this.renderAndEnqueue({
      ctx,
      template: 'order-picked-up',
      subject: `Thanks for your order — ${ctx.restaurant.name}`,
      preheader: `Order #${ctx.order.orderNumber} — enjoy! Tap to leave a review.`,
      tag: 'order-picked-up',
      idempotencyKey: `order-picked-up:${orderId}`,
      extraVars: { reviewUrl },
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

  /** Guest moved their booking via the manage link. Keyed on the new slot so each change sends once. */
  async sendReservationUpdated(reservationId: string): Promise<void> {
    const ctx = await this.loadReservationContext(reservationId);
    if (!ctx) return;
    await this.renderAndEnqueue({
      ctx,
      template: 'reservation-updated',
      subject: `Reservation updated: ${ctx.reservation.dateFormatted} — ${ctx.restaurant.name}`,
      preheader: `${ctx.reservation.partySize} on ${ctx.reservation.dayName} at ${ctx.reservation.timeFormatted}.`,
      tag: 'reservation-updated',
      idempotencyKey: `reservation-updated:${reservationId}:${ctx.reservation.reservedAtMs}:${ctx.reservation.partySize}`,
    });
  }

  /**
   * Tell the restaurant a guest changed or cancelled online. Goes to
   * Restaurant.email (the same address guests reply to). Operational notice,
   * so no customer opt-out check and no unsubscribe footer.
   */
  async sendRestaurantReservationChange(
    reservationId: string,
    change: 'RESCHEDULED' | 'CANCELLED',
    previous?: { reservedAt: Date; partySize: number },
  ): Promise<void> {
    const r = await this.prisma.reservation.findUnique({
      where: { id: reservationId },
      include: { restaurant: true },
    });
    if (!r) return;
    if (!r.restaurant.email) {
      this.logger.debug(`skip restaurant email: restaurant ${r.restaurantId} has no email`);
      return;
    }
    const tz = r.restaurant.timezone || 'UTC';
    const fmt = (d: Date) => formatInTimeZone(d, tz, "EEE, MMM d 'at' h:mm a");
    const esc = escapeHtmlBasic;
    const guest = `${esc(r.customerName)}${r.customerPhone ? ` (${esc(r.customerPhone)})` : ''}`;
    const subject =
      change === 'CANCELLED'
        ? `Reservation cancelled by guest: ${r.customerName}, ${fmt(r.reservedAt)}`
        : `Reservation changed by guest: ${r.customerName}, now ${fmt(r.reservedAt)}`;
    const lines =
      change === 'CANCELLED'
        ? [`<p><strong>${guest}</strong> cancelled their reservation online.</p>`,
           `<p>Was: party of ${r.partySize}, ${esc(fmt(r.reservedAt))}</p>`]
        : [`<p><strong>${guest}</strong> changed their reservation online.</p>`,
           previous ? `<p>Was: party of ${previous.partySize}, ${esc(fmt(previous.reservedAt))}</p>` : '',
           `<p><strong>Now: party of ${r.partySize}, ${esc(fmt(r.reservedAt))}</strong></p>`];
    const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,Helvetica,Arial,sans-serif;color:#222;">${lines.join('')}<p style="color:#666;font-size:13px;">See it in your dashboard under Reservations.</p></body></html>`;
    const idempotencyKey = `restaurant-reservation-${change.toLowerCase()}:${reservationId}:${r.reservedAt.getTime()}:${r.partySize}`;
    await this.queue.add(
      SEND_EMAIL_JOB,
      {
        to: r.restaurant.email,
        fromName: 'RunYourTable',
        replyTo: r.customerEmail ?? null,
        subject,
        html,
        tag: 'restaurant-reservation-change',
        idempotencyKey,
      } satisfies SendEmailJobData,
      { jobId: idempotencyKey.replace(/:/g, '-'), attempts: 5, backoff: { type: 'exponential', delay: 5_000 } },
    );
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
    await this.queue.add(RESERVATION_REMINDER_JOB, { reservationId } satisfies ReservationReminderJobData, {
      delay: delayMs,
      jobId: reminderJobId(reservationId),
      attempts: 3,
      backoff: { type: 'exponential', delay: 10_000 },
    });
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

  // ─── Newsletter send (per-recipient fan-out target) ────────────────────────

  /**
   * Send one newsletter to one recipient. Called by NotificationsProcessor for
   * SEND_NEWSLETTER_JOB. Idempotent on re-run via the recipient's status check.
   *
   * The unsubscribe footer is appended here — never trust the agent's HTML to
   * carry a compliant link. Same HMAC token + /u/ route as transactional mail.
   *
   * After updating the recipient, if no QUEUED siblings remain, the parent
   * Newsletter is rolled up to SENT/FAILED. Inline rather than via a cross-
   * module call to avoid an import circle with NewslettersService.
   */
  async sendNewsletterToRecipient(recipientId: string): Promise<void> {
    const recipient = await this.prisma.newsletterRecipient.findUnique({
      where: { id: recipientId },
      include: {
        newsletter: {
          include: {
            organization: {
              include: {
                restaurants: { take: 1, orderBy: { createdAt: 'asc' } },
              },
            },
          },
        },
        customer: { select: { id: true, emailOptOut: true, marketingOptIn: true } },
      },
    });

    if (!recipient) {
      this.logger.warn(`skip newsletter: recipient ${recipientId} not found`);
      return;
    }
    if (recipient.status !== 'QUEUED') {
      this.logger.debug(`skip newsletter: recipient ${recipientId} already ${recipient.status}`);
      return;
    }
    if (!recipient.customer) {
      await this.markRecipientFailed(recipientId, 'customer row missing');
      return;
    }
    // Re-check the customer's consent at send time — a fast unsubscribe between
    // enqueue and delivery shouldn't result in a send.
    if (recipient.customer.emailOptOut || !recipient.customer.marketingOptIn) {
      await this.markRecipientFailed(recipientId, 'consent revoked before send');
      await this.finalizeNewsletterIfComplete(recipient.newsletterId);
      return;
    }

    const restaurant = recipient.newsletter.organization.restaurants[0];
    const fromName = restaurant?.name ?? 'RunYourTable';
    const replyTo = restaurant?.email ?? null;

    const unsubscribeUrl = `${this.appPublicUrl}/u/${this.generateUnsubscribeToken(recipient.customerId)}`;
    const html = wrapNewsletterHtml({
      subject: recipient.newsletter.subject,
      bodyHtml: recipient.newsletter.bodyHtml,
      restaurantName: fromName,
      unsubscribeUrl,
    });

    try {
      const result = await this.resend.send({
        from: `${fromName} <${this.fromAddress}>`,
        to: recipient.email,
        replyTo: replyTo ?? undefined,
        subject: recipient.newsletter.subject,
        html,
        text: recipient.newsletter.bodyText + `\n\n---\nUnsubscribe: ${unsubscribeUrl}`,
        headers: {
          'X-Entity-Ref-ID': `newsletter-recipient-${recipientId}`,
          // RFC 8058 one-click — Resend / Gmail / Yahoo all read this.
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
        tags: [
          { name: 'type', value: 'newsletter' },
          { name: 'newsletter_id', value: recipient.newsletterId },
        ],
      } satisfies SendInput);

      await this.prisma.newsletterRecipient.update({
        where: { id: recipientId },
        data: { status: 'SENT', sentAt: new Date(), resendId: result.id },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'send failed';
      await this.markRecipientFailed(recipientId, message);
      throw err; // surface to BullMQ for retry
    } finally {
      await this.finalizeNewsletterIfComplete(recipient.newsletterId);
    }
  }

  private async markRecipientFailed(recipientId: string, reason: string): Promise<void> {
    await this.prisma.newsletterRecipient.updateMany({
      where: { id: recipientId, status: 'QUEUED' },
      data: { status: 'FAILED', failureReason: reason.slice(0, 500) },
    });
  }

  /**
   * Roll the parent Newsletter to a terminal status when no QUEUED siblings
   * remain. Idempotent — only writes if the parent is still SENDING.
   */
  private async finalizeNewsletterIfComplete(newsletterId: string): Promise<void> {
    const remaining = await this.prisma.newsletterRecipient.count({
      where: { newsletterId, status: 'QUEUED' },
    });
    if (remaining > 0) return;

    const sentCount = await this.prisma.newsletterRecipient.count({
      where: { newsletterId, status: 'SENT' },
    });
    await this.prisma.newsletter.updateMany({
      where: { id: newsletterId, status: 'SENDING' },
      data: {
        status: sentCount > 0 ? 'SENT' : 'FAILED',
        sentAt: new Date(),
      },
    });
  }

  // ─── Internal helpers ──────────────────────────────────────────────────────

  /**
   * Public storefront review link for an order: `<origin>/review?t=<token>`.
   * A custom domain wins (always https). Otherwise the tenant subdomain is
   * injected into STOREFRONT_PUBLIC_BASE — a single per-environment base URL
   * (e.g. http://localhost:5174 in dev, https://runyourtable.com in prod) — so
   * scheme, host, and port all come from config. The signed token pre-selects
   * this order; without REVIEW_TOKEN_SECRET the link degrades to a plain
   * /review. Null when the org has no storefront.
   */
  private async buildReviewUrl(organizationId: string, orderId: string): Promise<string | null> {
    const origin = await this.storefrontOrigin(organizationId);
    if (!origin) return null;

    const secret = process.env.REVIEW_TOKEN_SECRET;
    const query = secret
      ? `?t=${encodeURIComponent(signOrderToken(orderId, secret, { now: Date.now(), ttlSeconds: 60 * 60 * 24 * 75 }))}`
      : '';
    return `${origin}/review${query}`;
  }

  /**
   * Guest "manage reservation" link: `<origin>/reservation?t=<token>`. Null
   * (template falls back to "reply to this email") when there's no storefront
   * or RESERVATION_TOKEN_SECRET is unset.
   */
  private async buildReservationManageUrl(organizationId: string, reservationId: string, reservedAt: Date): Promise<string | null> {
    const secret = process.env.RESERVATION_TOKEN_SECRET;
    if (!secret) return null;
    const origin = await this.storefrontOrigin(organizationId);
    if (!origin) return null;
    return `${origin}/reservation?t=${encodeURIComponent(signReservationToken(reservationId, reservedAt, secret))}`;
  }

  /** Custom domain wins (always https); otherwise the subdomain on STOREFRONT_PUBLIC_BASE. */
  private async storefrontOrigin(organizationId: string): Promise<string | null> {
    const storefront = await this.prisma.storefront.findUnique({
      where: { organizationId },
      select: { subdomain: true, customDomain: true },
    });
    if (!storefront) return null;
    if (storefront.customDomain) return `https://${storefront.customDomain}`;
    const base = process.env.STOREFRONT_PUBLIC_BASE ?? 'https://runyourtable.com';
    const u = new URL(base);
    u.hostname = `${storefront.subdomain}.${u.hostname}`;
    return u.origin;
  }

  private async renderAndEnqueue(opts: {
    ctx: OrderContext | ReservationContext;
    template: string;
    subject: string;
    preheader: string;
    tag: string;
    idempotencyKey: string;
    extraVars?: Record<string, unknown>;
  }): Promise<void> {
    const { ctx, template, subject, preheader, tag, idempotencyKey, extraVars } = opts;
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
    if (extraVars) Object.assign(vars, extraVars);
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
          select: { id: true, emailOptOut: true, email: true, accountId: true },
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
    // The typed address can belong to another customer, whose opt-out counts too.
    if (toEmail !== order.customer.email) {
      const addressOwner = await this.prisma.customer.findUnique({
        where: { organizationId_email: { organizationId: order.restaurant.organizationId, email: toEmail } },
        select: { id: true, emailOptOut: true },
      });
      if (addressOwner?.emailOptOut) {
        this.logger.debug(`skip email: customer ${addressOwner.id} opted out`);
        return null;
      }
    }

    // The typed name: the customer row can be someone else's, matched by a typed phone.
    const firstName = order.customerName.trim().split(/\s+/)[0] || 'there';

    // estimatedReadyAt is the time a POS accepted the order for.
    const pickupTime = order.estimatedReadyAt ?? order.scheduledFor;

    const pointsToEarn = order.customer.accountId
      ? await this.loyalty.previewEarn(order.restaurant.organizationId, order.subtotalInCents)
      : 0;

    return {
      kind: 'order',
      customerId: order.customer.id,
      firstName,
      toEmail,
      restaurant: {
        name: order.restaurant.name,
        email: order.restaurant.email,
        organizationId: order.restaurant.organizationId,
      },
      restaurantVars: restaurantToVars(order.restaurant),
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        type: order.type,
        paymentMethod: order.paymentMethod,
        deliveryAddress: order.deliveryAddress,
        cancellationReason: order.cancellationReason,
        courierTrackingUrl: order.courierTrackingUrl,
        notes: order.notes,
        pickupTimeFormatted: pickupTime
          ? formatInTimeZone(pickupTime, order.restaurant.timezone || 'UTC', 'h:mm a')
          : null,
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
        customer: { select: { id: true, emailOptOut: true, email: true } },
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

    // The typed name: the customer row can be someone else's, matched by a typed phone.
    const firstName = reservation.customerName.trim().split(/\s+/)[0] || 'there';
    const tz = reservation.restaurant.timezone || 'UTC';
    const reservedAt = reservation.reservedAt;

    return {
      kind: 'reservation',
      customerId: reservation.customer.id,
      firstName,
      toEmail,
      restaurant: {
        name: reservation.restaurant.name,
        email: reservation.restaurant.email,
        organizationId: reservation.restaurant.organizationId,
      },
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
        reservedAtMs: reservedAt.getTime(),
        manageUrl:
          reservation.status === 'CONFIRMED'
            ? await this.buildReservationManageUrl(reservation.organizationId, reservation.id, reservedAt)
            : null,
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

/**
 * Wrap the agent-produced newsletter HTML in a minimal email-safe layout
 * with a compliant unsubscribe footer. The agent only writes the inner
 * content (allowlisted tags only — validated upstream); the footer and
 * outer chrome are owned by the platform and cannot be overridden.
 */
function wrapNewsletterHtml(args: {
  subject: string;
  bodyHtml: string;
  restaurantName: string;
  unsubscribeUrl: string;
}): string {
  const safeRestaurant = escapeHtmlBasic(args.restaurantName);
  const safeSubject = escapeHtmlBasic(args.subject);
  const safeUnsub = escapeHtmlBasic(args.unsubscribeUrl);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeSubject}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#222;">
<div style="max-width:560px;margin:0 auto;padding:24px;background:#fff;">
${args.bodyHtml}
<hr style="border:none;border-top:1px solid #eee;margin:32px 0 16px;">
<p style="font-size:12px;color:#888;line-height:1.5;margin:0;">
You're receiving this because you opted in to updates from ${safeRestaurant}.
<br>
<a href="${safeUnsub}" style="color:#888;">Unsubscribe</a>
</p>
</div>
</body></html>`;
}

function escapeHtmlBasic(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
  restaurant: { name: string; email: string | null; organizationId: string };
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
  notes: string | null;
  /** Scheduled pickup time (restaurant-local), null for ASAP. */
  pickupTimeFormatted: string | null;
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
  reservedAtMs: number;
  /** Signed guest self-serve link; null when unavailable or not CONFIRMED. */
  manageUrl: string | null;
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
