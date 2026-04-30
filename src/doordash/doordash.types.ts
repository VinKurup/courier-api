/**
 * DoorDash Drive API request/response shapes.
 * Reference: https://developer.doordash.com/en-US/api/drive
 */

export interface DoorDashAddress {
  street: string;
  unit?: string;
  city: string;
  state: string;
  zip: string;
  country?: string;
}

export interface QuoteParams {
  externalDeliveryId: string;
  pickupAddress: string; // single-line address
  dropoffAddress: string;
  pickupPhoneNumber: string;
  dropoffPhoneNumber: string;
  orderValueInCents: number;
}

export interface QuoteResult {
  feeInCents: number;
  etaMinutes: number;
  externalDeliveryId: string;
}

export interface CreateDeliveryParams {
  externalDeliveryId: string; // our Order.id, used for idempotency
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
}

export interface CreateDeliveryResult {
  externalDeliveryId: string;
  trackingUrl: string;
  feeInCents: number;
}

export interface DoorDashDelivery {
  externalDeliveryId: string;
  deliveryStatus: string;
  trackingUrl: string;
  feeInCents: number;
  pickupTimeEstimated?: string;
  dropoffTimeEstimated?: string;
}

/**
 * DoorDash webhook event payload — sent on delivery status transitions.
 * https://developer.doordash.com/en-US/docs/drive/tutorials/Webhooks
 */
export interface DoorDashWebhookEvent {
  event_id: string;
  event_name: string; // e.g. dasher_confirmed, picked_up, dropped_off, delivery_cancelled
  external_delivery_id: string;
  created_at: string;
  data?: Record<string, unknown>;
}
