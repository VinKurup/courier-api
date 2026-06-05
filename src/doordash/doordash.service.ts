import { Injectable, Logger, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import * as crypto from 'crypto';
import axios, { AxiosError, AxiosInstance } from 'axios';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { EmailService } from 'src/notifications/email.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { OrderStatus } from 'src/generated/prisma/client';
import {
  QuoteParams,
  QuoteResult,
  CreateDeliveryParams,
  CreateDeliveryResult,
  DoorDashDelivery,
  DoorDashWebhookEvent,
} from './doordash.types';

const JWT_EXPIRY_SECONDS = 30;
const DEFAULT_API_BASE = 'https://openapi.doordash.com';

@Injectable()
export class DoorDashService {
  private readonly logger = new Logger(DoorDashService.name);
  private readonly developerId: string;
  private readonly keyId: string;
  private readonly signingSecret: string;
  private readonly webhookSecret: string;
  private readonly http: AxiosInstance;

  constructor(
    private prisma: PrismaService,
    private loyalty: LoyaltyService,
    private email: EmailService,
    private realtime: RealtimeService,
  ) {
    this.developerId = process.env.DOORDASH_DEVELOPER_ID ?? '';
    this.keyId = process.env.DOORDASH_KEY_ID ?? '';
    this.signingSecret = process.env.DOORDASH_SIGNING_SECRET ?? '';
    this.webhookSecret = process.env.DOORDASH_WEBHOOK_SECRET ?? '';

    const baseURL = process.env.DOORDASH_API_BASE ?? DEFAULT_API_BASE;
    this.http = axios.create({ baseURL, timeout: 15_000 });

    if (!this.developerId || !this.keyId || !this.signingSecret) {
      this.logger.warn(
        'DoorDash credentials not configured — service will fail at runtime. Set DOORDASH_DEVELOPER_ID/KEY_ID/SIGNING_SECRET.',
      );
    }
  }

  // ─── Outbound API ──────────────────────────────────────────────────────────

  async getQuote(params: QuoteParams): Promise<QuoteResult> {
    const body = this.buildEstimateBody(params);
    const data = await this.request<Record<string, unknown>>('POST', '/drive/v1/estimates', body);
    return {
      feeInCents: this.numberOr(data.fee, 0),
      etaMinutes: this.estimateMinutesFrom(data.delivery_time as string | undefined),
      externalDeliveryId: params.externalDeliveryId, // Drive Classic estimates have their own `id` we don't track
    };
  }

  async createDelivery(params: CreateDeliveryParams): Promise<CreateDeliveryResult> {
    const body = this.buildDeliveryBody(params);
    const data = await this.request<Record<string, unknown>>('POST', '/drive/v1/deliveries', body);
    return {
      externalDeliveryId: String(data.external_delivery_id ?? params.externalDeliveryId),
      trackingUrl: String(data.delivery_tracking_url ?? ''),
      feeInCents: this.numberOr(data.fee, 0),
    };
  }

  async getDelivery(externalDeliveryId: string): Promise<DoorDashDelivery> {
    const data = await this.request<Record<string, unknown>>(
      'GET',
      `/drive/v1/deliveries/${encodeURIComponent(externalDeliveryId)}`,
    );
    return {
      externalDeliveryId: String(data.external_delivery_id ?? externalDeliveryId),
      deliveryStatus: String(data.status ?? 'unknown'),
      trackingUrl: String(data.delivery_tracking_url ?? ''),
      feeInCents: this.numberOr(data.fee, 0),
      pickupTimeEstimated: data.estimated_pickup_time as string | undefined,
      dropoffTimeEstimated: data.estimated_delivery_time as string | undefined,
    };
  }

  async cancelDelivery(externalDeliveryId: string): Promise<void> {
    await this.request('PUT', `/drive/v1/deliveries/${encodeURIComponent(externalDeliveryId)}/cancel`, {});
  }

  // ─── Inbound webhook ───────────────────────────────────────────────────────

  /** HMAC-SHA256 of raw body using DOORDASH_WEBHOOK_SECRET, hex-encoded. */
  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!this.webhookSecret || !signature) return false;
    const computed = crypto.createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
    try {
      const a = Buffer.from(computed, 'hex');
      const b = Buffer.from(signature, 'hex');
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  /** Map a webhook event to an Order status transition. Idempotent: same event twice = no-op. */
  async handleEvent(event: DoorDashWebhookEvent): Promise<void> {
    const orderStatus = this.mapEventToOrderStatus(event.event_name);
    if (!orderStatus) {
      this.logger.debug(`Ignoring DoorDash event ${event.event_name}`);
      return;
    }

    const order = await this.prisma.order.findFirst({
      where: { courierExternalId: event.external_delivery_id },
    });
    if (!order) {
      this.logger.warn(`No order matched DoorDash external_delivery_id=${event.external_delivery_id}`);
      return;
    }

    // Idempotency: don't move backwards or repeat already-set terminal status.
    if (order.status === orderStatus) return;

    const data: Record<string, unknown> = { status: orderStatus };
    if (orderStatus === OrderStatus.PICKED_UP && !order.pickedUpAt) data.pickedUpAt = new Date();
    if (orderStatus === OrderStatus.DELIVERED && !order.deliveredAt) data.deliveredAt = new Date();
    if (orderStatus === OrderStatus.CANCELLED && !order.cancelledAt) {
      data.cancelledAt = new Date();
      data.cancellationReason = 'DoorDash cancelled';
    }

    await this.prisma.order.update({ where: { id: order.id }, data });
    this.logger.log(`Order ${order.id} → ${orderStatus} (DoorDash event ${event.event_name})`);

    if (orderStatus === OrderStatus.PICKED_UP) {
      await this.email.sendOrderOutForDelivery(order.id);
      await this.realtime.emitOrderStatusById(order.id, orderStatus);
    } else if (orderStatus === OrderStatus.DELIVERED) {
      await this.creditLoyaltyOnDelivery(order.id);
      await this.email.sendOrderDelivered(order.id);
      await this.realtime.emitOrderStatusById(order.id, orderStatus);
    } else if (orderStatus === OrderStatus.CANCELLED) {
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
      await this.email.sendOrderCancelled(order.id);
      // Use the existing cancel channel for consistency with operator-initiated
      // cancels; the orders page already invalidates Today on order:cancelled.
      await this.realtime.emitOrderCancelledById(order.id);
    }
  }

  /**
   * On DELIVERED: bump customer order/spend aggregates and delegate loyalty
   * accrual to LoyaltyService. Guests (no Customer row or no accountId) skip
   * loyalty but still aren't tracked as customers.
   */
  private async creditLoyaltyOnDelivery(orderId: string): Promise<void> {
    const fresh = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        subtotalInCents: true,
        restaurant: { select: { organizationId: true } },
        customer: { select: { id: true, accountId: true } },
      },
    });
    if (!fresh?.customer?.accountId) return;

    await this.prisma.customer.update({
      where: { id: fresh.customer.id },
      data: {
        totalOrders: { increment: 1 },
        totalSpentInCents: { increment: fresh.subtotalInCents },
      },
    });

    await this.loyalty.creditOrderEarn({
      organizationId: fresh.restaurant.organizationId,
      customerId: fresh.customer.id,
      orderId,
      subtotalInCents: fresh.subtotalInCents,
    });
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private mapEventToOrderStatus(eventName: string): OrderStatus | null {
    // DoorDash event names: https://developer.doordash.com/en-US/docs/drive/tutorials/Webhooks
    // Dasher-confirmed events (dasher assigned, en route to pickup) are intentionally
    // unmapped — the customer-visible status only changes on pickup/delivery/cancel.
    switch (eventName) {
      case 'dasher_picked_up':
      case 'picked_up':
        return OrderStatus.PICKED_UP;
      case 'dasher_dropped_off':
      case 'dropped_off':
        return OrderStatus.DELIVERED;
      case 'delivery_cancelled':
      case 'cancelled':
        return OrderStatus.CANCELLED;
      default:
        return null;
    }
  }

  /**
   * Build a Drive Classic estimate request body. Drive Classic accepts either
   * an inline `pickup_address` (object) or an `external_store_id` referencing
   * a portal-registered store. We send inline pickup; long-term we'll register
   * each Restaurant as a DoorDash store and pass its store ID instead.
   */
  private buildEstimateBody(params: QuoteParams): Record<string, unknown> {
    const pickupTime = new Date(Date.now() + 30 * 60_000).toISOString();
    return {
      pickup_address: parseAddress(params.pickupAddress),
      pickup_phone_number: toE164(params.pickupPhoneNumber),
      dropoff_address: parseAddress(params.dropoffAddress),
      order_value: params.orderValueInCents,
      pickup_time: pickupTime,
    };
  }

  /**
   * Build a Drive Classic delivery creation body. `customer` replaces v2's
   * flat dropoff_phone_number / dropoff_contact_* fields. Like estimates,
   * Drive Classic requires `pickup_time` or `delivery_time` — we send pickup
   * 30 min from now for ASAP orders.
   */
  private buildDeliveryBody(params: CreateDeliveryParams): Record<string, unknown> {
    const pickupTime = new Date(Date.now() + 30 * 60_000).toISOString();
    const body: Record<string, unknown> = {
      external_delivery_id: params.externalDeliveryId,
      pickup_address: parseAddress(params.pickupAddress),
      pickup_phone_number: toE164(params.pickupPhoneNumber),
      pickup_business_name: params.pickupBusinessName,
      pickup_time: pickupTime,
      dropoff_address: parseAddress(params.dropoffAddress),
      customer: {
        phone_number: toE164(params.dropoffPhoneNumber),
        first_name: params.dropoffContactGivenName,
        last_name: params.dropoffContactFamilyName,
      },
      order_value: params.orderValueInCents,
    };
    if (params.pickupInstructions) body.pickup_instructions = params.pickupInstructions;
    if (params.dropoffInstructions) body.dropoff_instructions = params.dropoffInstructions;
    if (params.tipInCents) body.tip = params.tipInCents;
    return body;
  }

  /** Sign a JWT for outbound DoorDash requests (HS256, short expiry, per-request). */
  private signJwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const secret = Buffer.from(this.signingSecret, 'base64');
    return jwt.sign(
      {
        aud: 'doordash',
        iss: this.developerId,
        kid: this.keyId,
        iat: now,
        exp: now + JWT_EXPIRY_SECONDS,
      },
      secret,
      { algorithm: 'HS256', header: { algorithm: 'HS256', 'dd-ver': 'DD-JWT-V1' } as never },
    );
  }

  private async request<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    const token = this.signJwt();
    try {
      const res = await this.http.request<T>({
        method,
        url: path,
        data: body,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      });
      return res.data;
    } catch (err) {
      const ax = err as AxiosError<Record<string, unknown>>;
      const status = ax.response?.status;
      const data = ax.response?.data;
      // Drive v2 uses { message, field_errors }; Drive Classic uses different
      // shapes (e.g., { error, error_description } or just plain text). Dump
      // the full body if we can't pull a known message.
      const message =
        (typeof data?.message === 'string' && data.message) ||
        (typeof data?.error === 'string' && data.error) ||
        (typeof data?.error_description === 'string' && data.error_description) ||
        ax.message;
      const detail = data ? ` body=${JSON.stringify(data)}` : '';
      this.logger.error(`DoorDash ${method} ${path} failed (${status}): ${message}${detail}`);
      if (status && status >= 400 && status < 500) {
        // Likely permanent — out of range, malformed, etc. Don't retry.
        throw new BadRequestException(`DoorDash: ${message}`);
      }
      throw new ServiceUnavailableException(`DoorDash: ${message}`);
    }
  }

  private numberOr(v: unknown, fallback: number): number {
    return typeof v === 'number' ? v : fallback;
  }

  private estimateMinutesFrom(iso: string | undefined): number {
    if (!iso) return 0;
    const t = new Date(iso).getTime();
    if (isNaN(t)) return 0;
    return Math.max(0, Math.round((t - Date.now()) / 60_000));
  }
}

/**
 * Parse a comma-separated address string into the structured object Drive
 * Classic requires: { street, city, state, zip_code, country }. Naive — relies
 * on the address being formatted "Street, City, State/Province, Postal, Country".
 * Frontends should eventually collect structured fields and skip this entirely.
 */
function parseAddress(input: string): Record<string, string> {
  const parts = input
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    street: parts[0] ?? '',
    city: parts[1] ?? '',
    state: parts[2] ?? '',
    zip_code: parts[3] ?? '',
    country: parts[4] ?? 'US',
  };
}

/**
 * Normalize a North American phone to E.164. DoorDash rejects anything else.
 * Pass-through for already-E.164 inputs; assumes country code 1 for 10-digit
 * inputs (matches our restaurant + shopper market).
 */
function toE164(input: string): string {
  if (input.startsWith('+')) return input;
  const digits = input.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return input; // let DoorDash reject if still malformed; we don't want to corrupt unrecognized formats
}
