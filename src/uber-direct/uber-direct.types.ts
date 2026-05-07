/**
 * Uber Direct API request/response shapes.
 * Reference: https://developer.uber.com/docs/deliveries
 *
 * Field names mirror DoorDash's wrapper types so DispatchService stays
 * provider-agnostic — only the implementation differs.
 */

export interface QuoteParams {
  externalDeliveryId: string;
  pickupAddress: string;
  dropoffAddress: string;
  pickupPhoneNumber: string;
  dropoffPhoneNumber: string;
  orderValueInCents: number;
}

export interface QuoteResult {
  feeInCents: number;
  etaMinutes: number;
  externalDeliveryId: string;
  /** Uber's quote id — pass to createDelivery to lock in the quoted fee. */
  quoteId?: string;
}

export interface CreateDeliveryParams {
  externalDeliveryId: string;
  pickupAddress: string;
  pickupBusinessName: string;
  pickupPhoneNumber: string;
  pickupInstructions?: string;
  dropoffAddress: string;
  dropoffPhoneNumber: string;
  dropoffInstructions?: string;
  dropoffContactGivenName?: string;
  dropoffContactFamilyName?: string;
  orderValueInCents: number;
  tipInCents?: number;
  /** Optional Uber quote id from a prior getQuote() call. */
  quoteId?: string;
}

export interface CreateDeliveryResult {
  externalDeliveryId: string;
  trackingUrl: string;
  feeInCents: number;
}

export interface UberDirectDelivery {
  externalDeliveryId: string;
  deliveryStatus: string;
  trackingUrl: string;
  feeInCents: number;
  pickupTimeEstimated?: string;
  dropoffTimeEstimated?: string;
}

/**
 * Uber Direct webhook payload — sent on delivery status transitions.
 * https://developer.uber.com/docs/deliveries/webhooks
 *
 * Event types we care about: `event.delivery_status`. The `data.status`
 * field carries the actual lifecycle state (pickup_complete, delivered, etc.).
 */
export interface UberDirectWebhookEvent {
  event_id?: string;
  event_type: string;
  event_time?: number;
  delivery_id?: string;
  status?: string;
  data?: {
    id?: string;
    external_id?: string;
    status?: string;
    [key: string]: unknown;
  };
}
