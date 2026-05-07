import {
  IsString,
  IsNotEmpty,
  IsNumber,
  IsArray,
  IsOptional,
  IsEnum,
  IsBoolean,
  ValidateNested,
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

  @IsNumber()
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

  @IsNumber()
  quantity: number;

  @IsNumber()
  unitPriceInCents: number;

  @IsString()
  @IsOptional()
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

  @IsString()
  @IsNotEmpty()
  customerPhone: string;

  @IsString()
  @IsOptional()
  customerEmail?: string;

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

  @IsNumber()
  @IsOptional()
  deliveryFeeInCents?: number;

  /** What we owe DoorDash for this delivery (from the quote endpoint). */
  @IsNumber()
  @IsOptional()
  courierCostInCents?: number;

  @IsNumber()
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
  notes?: string;

  @IsString()
  @IsOptional()
  scheduledFor?: string; // ISO datetime

  // Payment — required when going through the /payments/checkout endpoint.
  // Optional here so internal callers (POS sync, agent flow) can still create
  // orders without a customer-selected payment method.
  @IsEnum(PaymentMethod)
  @IsOptional()
  paymentMethod?: PaymentMethod;
}
