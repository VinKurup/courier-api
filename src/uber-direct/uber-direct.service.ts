import { Injectable, Logger, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import axios, { AxiosError, AxiosInstance } from 'axios';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { OrderStatus } from 'src/generated/prisma/client';
import {
  QuoteParams,
  QuoteResult,
  CreateDeliveryParams,
  CreateDeliveryResult,
  UberDirectDelivery,
  UberDirectWebhookEvent,
} from './uber-direct.types';

const DEFAULT_API_BASE = 'https://api.uber.com';
const OAUTH_TOKEN_URL = 'https://login.uber.com/oauth/v2/token';
const OAUTH_SCOPE = 'eats.deliveries';
// Refresh slightly before expiry so we never send a stale token.
const TOKEN_REFRESH_BUFFER_MS = 60_000;

@Injectable()
export class UberDirectService {
  private readonly logger = new Logger(UberDirectService.name);
  private readonly customerId: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly webhookSecret: string;
  private readonly http: AxiosInstance;

  private cachedToken: { accessToken: string; expiresAt: number } | null = null;

  constructor(
    private prisma: PrismaService,
    private loyalty: LoyaltyService,
    private realtime: RealtimeService,
  ) {
    this.customerId = process.env.UBER_DIRECT_CUSTOMER_ID ?? '';
    this.clientId = process.env.UBER_DIRECT_CLIENT_ID ?? '';
    this.clientSecret = process.env.UBER_DIRECT_CLIENT_SECRET ?? '';
    this.webhookSecret = process.env.UBER_DIRECT_WEBHOOK_SECRET ?? '';

    const baseURL = process.env.UBER_DIRECT_API_BASE ?? DEFAULT_API_BASE;
    this.http = axios.create({ baseURL, timeout: 15_000 });

    if (!this.customerId || !this.clientId || !this.clientSecret) {
      this.logger.warn(
        'Uber Direct credentials not configured — service will fail at runtime. Set UBER_DIRECT_CUSTOMER_ID/CLIENT_ID/CLIENT_SECRET.',
      );
    }
  }

  // ─── Outbound API ──────────────────────────────────────────────────────────

  async getQuote(params: QuoteParams): Promise<QuoteResult> {
    const body = this.buildQuoteBody(params);
    const data = await this.request<Record<string, unknown>>(
      'POST',
      `/v1/customers/${encodeURIComponent(this.customerId)}/delivery_quotes`,
      body,
    );
    return {
      feeInCents: this.numberOr(data.fee, 0),
      etaMinutes: this.numberOr(data.duration, 0),
      externalDeliveryId: params.externalDeliveryId,
      quoteId: typeof data.id === 'string' ? data.id : undefined,
    };
  }

  async createDelivery(params: CreateDeliveryParams): Promise<CreateDeliveryResult> {
    const body = this.buildDeliveryBody(params);
    const data = await this.request<Record<string, unknown>>(
      'POST',
      `/v1/customers/${encodeURIComponent(this.customerId)}/deliveries`,
      body,
    );
    // Uber returns its own `id` (e.g. "del_..."); we return that as the
    // external delivery id since webhooks reference it via `data.id`.
    return {
      externalDeliveryId: String(data.id ?? params.externalDeliveryId),
      trackingUrl: String(data.tracking_url ?? ''),
      feeInCents: this.numberOr(data.fee, 0),
    };
  }

  async getDelivery(deliveryId: string): Promise<UberDirectDelivery> {
    const data = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/customers/${encodeURIComponent(this.customerId)}/deliveries/${encodeURIComponent(deliveryId)}`,
    );
    return {
      externalDeliveryId: String(data.id ?? deliveryId),
      deliveryStatus: String(data.status ?? 'unknown'),
      trackingUrl: String(data.tracking_url ?? ''),
      feeInCents: this.numberOr(data.fee, 0),
      pickupTimeEstimated: data.pickup_eta as string | undefined,
      dropoffTimeEstimated: data.dropoff_eta as string | undefined,
    };
  }

  async cancelDelivery(deliveryId: string): Promise<void> {
    await this.request(
      'POST',
      `/v1/customers/${encodeURIComponent(this.customerId)}/deliveries/${encodeURIComponent(deliveryId)}/cancel`,
      {},
    );
  }

  // ─── Inbound webhook ───────────────────────────────────────────────────────

  /** HMAC-SHA256 of raw body using UBER_DIRECT_WEBHOOK_SECRET, hex-encoded. */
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
  async handleEvent(event: UberDirectWebhookEvent): Promise<void> {
    // Uber wraps the lifecycle status under `data.status` for delivery_status
    // events. Fall back to top-level `status` for other event shapes.
    const status = event.data?.status ?? event.status;
    const orderStatus = this.mapStatusToOrderStatus(status);
    if (!orderStatus) {
      this.logger.debug(`Ignoring Uber Direct event ${event.event_type} (status=${status ?? 'n/a'})`);
      return;
    }

    // Match by our Order.id (sent as `external_id` on createDelivery) when
    // present; otherwise by Uber's delivery id stored in courierExternalId.
    const externalId = event.data?.external_id;
    const deliveryId = event.data?.id ?? event.delivery_id;
    const order = externalId
      ? await this.prisma.order.findUnique({ where: { id: externalId } })
      : deliveryId
        ? await this.prisma.order.findFirst({ where: { courierExternalId: deliveryId } })
        : null;
    if (!order) {
      this.logger.warn(
        `No order matched Uber Direct event (external_id=${externalId ?? 'n/a'}, delivery_id=${deliveryId ?? 'n/a'})`,
      );
      return;
    }

    if (order.status === orderStatus) return;

    const data: Record<string, unknown> = { status: orderStatus };
    if (orderStatus === OrderStatus.PICKED_UP && !order.pickedUpAt) data.pickedUpAt = new Date();
    if (orderStatus === OrderStatus.DELIVERED && !order.deliveredAt) data.deliveredAt = new Date();
    if (orderStatus === OrderStatus.CANCELLED && !order.cancelledAt) {
      data.cancelledAt = new Date();
      data.cancellationReason = 'Uber Direct cancelled';
    }

    await this.prisma.order.update({ where: { id: order.id }, data });
    this.logger.log(`Order ${order.id} → ${orderStatus} (Uber Direct status ${status})`);

    if (orderStatus === OrderStatus.DELIVERED) {
      await this.creditLoyaltyOnDelivery(order.id);
    }

    if (orderStatus === OrderStatus.CANCELLED) {
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
      await this.realtime.emitOrderCancelledById(order.id);
    } else {
      await this.realtime.emitOrderStatusById(order.id, orderStatus);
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

  private mapStatusToOrderStatus(status: string | undefined): OrderStatus | null {
    // Uber Direct delivery lifecycle:
    //   pending → pickup → pickup_complete → dropoff → delivered
    //   canceled / returned are terminal failures.
    // We surface only pickup-complete, delivered, and cancellations to shoppers;
    // intermediate courier-routing states stay internal.
    switch (status) {
      case 'pickup_complete':
        return OrderStatus.PICKED_UP;
      case 'delivered':
        return OrderStatus.DELIVERED;
      case 'canceled':
      case 'returned':
        return OrderStatus.CANCELLED;
      default:
        return null;
    }
  }

  private buildQuoteBody(params: QuoteParams): Record<string, unknown> {
    return {
      pickup_address: params.pickupAddress,
      dropoff_address: params.dropoffAddress,
      pickup_phone_number: toE164(params.pickupPhoneNumber),
      dropoff_phone_number: toE164(params.dropoffPhoneNumber),
      manifest_total_value: params.orderValueInCents,
    };
  }

  /**
   * Uber Direct requires `manifest_items` for pickup-size estimation. We send
   * a single placeholder item sized "small" — sufficient for the pilot since
   * food bags are uniform; can switch to real per-item manifests later.
   */
  private buildDeliveryBody(params: CreateDeliveryParams): Record<string, unknown> {
    const body: Record<string, unknown> = {
      pickup_name: params.pickupBusinessName,
      pickup_business_name: params.pickupBusinessName,
      pickup_address: params.pickupAddress,
      pickup_phone_number: toE164(params.pickupPhoneNumber),
      dropoff_name:
        [params.dropoffContactGivenName, params.dropoffContactFamilyName].filter(Boolean).join(' ') || 'Customer',
      dropoff_address: params.dropoffAddress,
      dropoff_phone_number: toE164(params.dropoffPhoneNumber),
      manifest_items: [{ name: 'Food order', quantity: 1, size: 'small' }],
      manifest_total_value: params.orderValueInCents,
      external_id: params.externalDeliveryId,
    };
    if (params.pickupInstructions) body.pickup_notes = params.pickupInstructions;
    if (params.dropoffInstructions) body.dropoff_notes = params.dropoffInstructions;
    if (params.tipInCents) body.tip = params.tipInCents;
    if (params.quoteId) body.quote_id = params.quoteId;
    return body;
  }

  /**
   * Fetch (or reuse cached) OAuth bearer token via client_credentials grant.
   * Uber's tokens are long-lived (~30 days) but we still refresh proactively
   * to avoid mid-request 401s.
   */
  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt - TOKEN_REFRESH_BUFFER_MS > Date.now()) {
      return this.cachedToken.accessToken;
    }

    try {
      const params = new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: 'client_credentials',
        scope: OAUTH_SCOPE,
      });
      const res = await axios.post<{ access_token: string; expires_in: number; token_type: string }>(
        OAUTH_TOKEN_URL,
        params.toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10_000 },
      );
      const expiresInMs = (res.data.expires_in ?? 0) * 1000;
      this.cachedToken = {
        accessToken: res.data.access_token,
        expiresAt: Date.now() + expiresInMs,
      };
      return res.data.access_token;
    } catch (err) {
      const ax = err as AxiosError<Record<string, unknown>>;
      const status = ax.response?.status;
      const message =
        (typeof ax.response?.data?.error_description === 'string' && ax.response.data.error_description) ||
        (typeof ax.response?.data?.error === 'string' && ax.response.data.error) ||
        ax.message;
      this.logger.error(`Uber Direct OAuth failed (${status}): ${message}`);
      throw new ServiceUnavailableException(`Uber Direct auth: ${message}`);
    }
  }

  private async request<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    const token = await this.getAccessToken();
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
      // Drop the cached token on 401 so the next call refreshes.
      if (status === 401) this.cachedToken = null;
      const message =
        (typeof data?.message === 'string' && data.message) ||
        (typeof data?.code === 'string' && data.code) ||
        (typeof data?.error === 'string' && data.error) ||
        ax.message;
      const detail = data ? ` body=${JSON.stringify(data)}` : '';
      this.logger.error(`Uber Direct ${method} ${path} failed (${status}): ${message}${detail}`);
      if (status && status >= 400 && status < 500) {
        throw new BadRequestException(`Uber Direct: ${message}`);
      }
      throw new ServiceUnavailableException(`Uber Direct: ${message}`);
    }
  }

  private numberOr(v: unknown, fallback: number): number {
    return typeof v === 'number' ? v : fallback;
  }
}

/**
 * Normalize a North American phone to E.164. Uber rejects anything else.
 * Pass-through for already-E.164 inputs; assumes country code 1 for 10-digit
 * inputs (matches our restaurant + shopper market).
 */
function toE164(input: string): string {
  if (input.startsWith('+')) return input;
  const digits = input.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return input;
}
