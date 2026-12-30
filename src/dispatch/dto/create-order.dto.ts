import {
  IsString,
  IsNotEmpty,
  IsInt,
  IsNumber,
  Min,
  IsArray,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsUUID,
  ValidateNested,
  MaxLength,
  IsISO8601,
} from 'class-validator';
import { Type } from 'class-transformer';
import { OrderType, PaymentMethod } from 'src/generated/prisma/client';

export class OrderItemModifierDto {
  @IsString()
  @IsOptional()
  modifierId?: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsNumber()
  priceInCents: number;

  @IsInt()
  @Min(1)
  @IsOptional()
  quantity?: number;
}

export class OrderItemDto {
  @IsString()
  @IsOptional()
  menuItemId?: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @IsNumber()
  unitPriceInCents: number;

  @IsString()
  @IsOptional()
  @MaxLength(200)
  notes?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemModifierDto)
  @IsOptional()
  modifiers?: OrderItemModifierDto[];
}

export class CreateOrderDto {
  @IsString()
  @IsNotEmpty()
  restaurantId: string;

  @IsEnum(OrderType)
  @IsOptional()
  type?: OrderType;

  @IsString()
  @IsNotEmpty()
  customerName: string;

  // Both required at checkout so the restaurant can always reach the customer.
  // Email is the notification channel (Resend); phone is needed for delivery
  // dispatch (DoorDash/Uber Direct require a dropoff phone) and last-mile
  // contact.
  @IsString()
  @IsNotEmpty()
  customerEmail: string;

  @IsString()
  @IsNotEmpty()
  customerPhone: string;

  // Delivery fields (required for DELIVERY type)
  @IsString()
  @IsOptional()
  deliveryAddress?: string;

  @IsNumber()
  @IsOptional()
  deliveryLat?: number;

  @IsNumber()
  @IsOptional()
  deliveryLng?: number;

  @IsString()
  @IsOptional()
  deliveryNotes?: string;

  @IsBoolean()
  @IsOptional()
  deliveryZoneOverride?: boolean;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items: OrderItemDto[];

  // Pricing (all in cents)
  @IsNumber()
  subtotalInCents: number;

  @IsNumber()
  taxInCents: number;

  @IsInt()
  @Min(0)
  @IsOptional()
  deliveryFeeInCents?: number;

  /** What we owe DoorDash for this delivery (from the quote endpoint). */
  @IsNumber()
  @IsOptional()
  courierCostInCents?: number;

  @IsInt()
  @Min(0)
  @IsOptional()
  tipInCents?: number;

  @IsNumber()
  @IsOptional()
  discountInCents?: number;

  @IsNumber()
  totalInCents: number;

  @IsBoolean()
  @IsOptional()
  deliveryFeeCharged?: boolean;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  notes?: string;

  @IsISO8601()
  @IsOptional()
  scheduledFor?: string; // ISO datetime

  // Payment — required when going through the /payments/checkout endpoint.
  // Optional here so internal callers (POS sync, agent flow) can still create
  // orders without a customer-selected payment method.
  @IsEnum(PaymentMethod)
  @IsOptional()
  paymentMethod?: PaymentMethod;

  /**
   * Optional coupon code. When set, the server re-validates and computes the
   * discount; any client-sent `discountInCents` is ignored. `totalInCents`
   * is recomputed server-side from the validated discount.
   */
  @IsString()
  @IsOptional()
  couponCode?: string;

  /**
   * Optional loyalty reward to redeem. Server re-validates against the signed-in
   * customer's balance; the reward's menu item is added as a $0 line and the
   * points are debited on payment capture, or at checkout when paying in store.
   */
  @IsString()
  @IsOptional()
  loyaltyRewardId?: string;

  /**
   * Idempotency key for the checkout attempt. The client generates one UUID per
   * checkout and keeps it stable across retries; the server returns the original
   * order instead of creating a duplicate. Operator/in-store orders may omit it.
   */
  @IsUUID()
  @IsOptional()
  clientRequestId?: string;

  /**
   * Explicit marketing consent captured at checkout. True flips the Customer's
   * marketingOptIn flag (and stamps marketingOptInAt + source). False / omitted
   * leaves existing consent untouched — an unchecked box on a repeat checkout
   * is not a revocation; opt-out goes through the unsubscribe link.
   */
  @IsBoolean()
  @IsOptional()
  marketingOptIn?: boolean;

  /**
   * Explicit consent to transactional order-status SMS captured at checkout.
   * True flips the Customer's smsOptIn (and stamps smsOptInAt + source). False
   * / omitted leaves existing consent untouched — opt-out is via texting STOP.
   */
  @IsBoolean()
  @IsOptional()
  smsOptIn?: boolean;
}
