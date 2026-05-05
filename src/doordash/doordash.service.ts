import { Injectable, Logger, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import * as crypto from 'crypto';
import axios, { AxiosError, AxiosInstance } from 'axios';
import { PrismaService } from 'src/prisma/prisma.service';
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

  constructor(private prisma: PrismaService) {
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
    const body = this.buildDeliveryRequestBody(params);
    const data = await this.request<Record<string, unknown>>('POST', '/drive/v2/quotes', body);
    return {
      feeInCents: this.numberOr(data.fee, 0),
      etaMinutes: this.estimateMinutesFrom(data.dropoff_time_estimated as string | undefined),
      externalDeliveryId: String(data.external_delivery_id ?? params.externalDeliveryId),
    };
  }

  async createDelivery(params: CreateDeliveryParams): Promise<CreateDeliveryResult> {
    const body = this.buildDeliveryRequestBody(params);
    const data = await this.request<Record<string, unknown>>('POST', '/drive/v2/deliveries', body);
    return {
      externalDeliveryId: String(data.external_delivery_id ?? params.externalDeliveryId),
      trackingUrl: String(data.tracking_url ?? ''),
      feeInCents: this.numberOr(data.fee, 0),
    };
  }

  async getDelivery(externalDeliveryId: string): Promise<DoorDashDelivery> {
    const data = await this.request<Record<string, unknown>>(
      'GET',
      `/drive/v2/deliveries/${encodeURIComponent(externalDeliveryId)}`,
    );
    return {
      externalDeliveryId: String(data.external_delivery_id ?? externalDeliveryId),
      deliveryStatus: String(data.delivery_status ?? 'unknown'),
      trackingUrl: String(data.tracking_url ?? ''),
      feeInCents: this.numberOr(data.fee, 0),
      pickupTimeEstimated: data.pickup_time_estimated as string | undefined,
      dropoffTimeEstimated: data.dropoff_time_estimated as string | undefined,
    };
  }

  async cancelDelivery(externalDeliveryId: string): Promise<void> {
    await this.request(
      'PUT',
      `/drive/v2/deliveries/${encodeURIComponent(externalDeliveryId)}/cancel`,
      {},
    );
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

  private buildDeliveryRequestBody(params: QuoteParams | CreateDeliveryParams): Record<string, unknown> {
    const body: Record<string, unknown> = {
      external_delivery_id: params.externalDeliveryId,
      pickup_address: params.pickupAddress,
      pickup_phone_number: params.pickupPhoneNumber,
      dropoff_address: params.dropoffAddress,
      dropoff_phone_number: params.dropoffPhoneNumber,
      order_value: params.orderValueInCents,
      currency: 'CAD',
    };

    if ('pickupBusinessName' in params) {
      body.pickup_business_name = params.pickupBusinessName;
      if (params.pickupInstructions) body.pickup_instructions = params.pickupInstructions;
      if (params.dropoffInstructions) body.dropoff_instructions = params.dropoffInstructions;
      if (params.dropoffContactGivenName) body.dropoff_contact_given_name = params.dropoffContactGivenName;
      if (params.dropoffContactFamilyName) body.dropoff_contact_family_name = params.dropoffContactFamilyName;
      if (params.tipInCents) body.tip = params.tipInCents;
    }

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
      const ax = err as AxiosError<{ message?: string; field_errors?: unknown }>;
      const status = ax.response?.status;
      const message = ax.response?.data?.message ?? ax.message;
      this.logger.error(`DoorDash ${method} ${path} failed (${status}): ${message}`);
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
