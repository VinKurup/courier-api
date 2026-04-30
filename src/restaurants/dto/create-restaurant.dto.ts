import { IsString, IsNotEmpty, IsNumber, IsOptional, IsBoolean, IsEnum } from 'class-validator';
import { DeliveryOffsetMode } from 'src/generated/prisma/client';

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

  @IsNumber()
  lat: number;

  @IsNumber()
  lng: number;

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

  @IsNumber()
  @IsOptional()
  maxDeliveryRadiusKm?: number;

  @IsEnum(DeliveryOffsetMode)
  @IsOptional()
  deliveryOffsetMode?: DeliveryOffsetMode;

  @IsNumber()
  @IsOptional()
  deliveryOffsetAmountInCents?: number;
}
