import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
} from 'class-validator';
import { DeliveryOffsetMode, PaymentMethod } from 'src/generated/prisma/client';

/**
 * Restaurant creation payload. The platform fills several fields that
 * shouldn't be a restaurant decision: lat/lng (Edmonton-center placeholder
 * until we go multi-city + add geocoding), and delivery radius (couriers
 * enforce their own — see DispatchService.getDeliveryQuote).
 */
export class CreateRestaurantDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  slug: string;

  @IsString()
  @IsNotEmpty()
  address: string;

  @IsString()
  @IsOptional()
  address2?: string;

  @IsString()
  @IsNotEmpty()
  city: string;

  @IsString()
  @IsNotEmpty()
  province: string;

  @IsString()
  @IsNotEmpty()
  postalCode: string;

  @IsString()
  @IsOptional()
  country?: string;

  // Optional: server defaults to Edmonton city center (53.5461, -113.4938) for
  // the pilot. When we go multi-city, swap in geocoding before insert.
  @IsNumber()
  @IsOptional()
  lat?: number;

  @IsNumber()
  @IsOptional()
  lng?: number;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  timezone?: string;

  @IsBoolean()
  @IsOptional()
  deliveryEnabled?: boolean;

  @IsEnum(DeliveryOffsetMode)
  @IsOptional()
  deliveryOffsetMode?: DeliveryOffsetMode;

  @IsNumber()
  @IsOptional()
  deliveryOffsetAmountInCents?: number;

  // Customer-facing payment methods this restaurant accepts at checkout.
  // Must contain at least one; the storefront filters its UI against this.
  @IsArray()
  @IsEnum(PaymentMethod, { each: true })
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsOptional()
  acceptedPaymentMethods?: PaymentMethod[];

  // Sales-tax registration. false = small supplier, charge no tax. The rate
  // itself is derived from province by the platform, not set here.
  @IsBoolean()
  @IsOptional()
  collectsTax?: boolean;

  @IsString()
  @IsOptional()
  taxNumber?: string;
}
